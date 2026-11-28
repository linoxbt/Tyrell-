// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {LaneRegistry} from "../src/LaneRegistry.sol";
import {MemoryAnchor} from "../src/MemoryAnchor.sol";
import {TyrellLedger} from "../src/TyrellLedger.sol";
import {ILaneRegistry} from "../src/interfaces/ILaneRegistry.sol";
import {ITyrellLedger} from "../src/interfaces/ITyrellLedger.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {AgentNetwork} from "../src/AgentNetwork.sol";
import {TestQieId} from "../src/TestQieId.sol";
import {IAgentRegistry} from "../src/interfaces/IAgentRegistry.sol";
import {IQieId} from "../src/interfaces/IQieId.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Checks the contracts against values computed by the TypeScript core package (test/vectors/core.json),
///         including anchoring and adding a payee with signatures made in TypeScript.
///         Regenerate the file with `pnpm --filter "./packages/core" vectors`.
contract VectorsTest is Test {
    string internal json;
    address internal signer;
    address internal owner = makeAddr("owner");

    function setUp() public {
        json = vm.readFile(string.concat(vm.projectRoot(), "/test/vectors/core.json"));
        signer = vm.parseJsonAddress(json, ".signer");
        vm.chainId(vm.parseJsonUint(json, ".chainId"));
    }

    function _memory() internal view returns (MemoryAnchor.Memory memory m) {
        m.id = bytes16(vm.parseJsonBytes(json, ".memory.id"));
        m.acct = vm.parseJsonBytes32(json, ".memory.acct");
        m.ns = vm.parseJsonBytes32(json, ".memory.ns");
        m.lane = uint8(vm.parseJsonUint(json, ".memory.lane"));
        m.kind = uint8(vm.parseJsonUint(json, ".memory.kind"));
        m.parentsHash = vm.parseJsonBytes32(json, ".memory.parentsHash");
        m.srcHash = vm.parseJsonBytes32(json, ".memory.srcHash");
        m.turn = bytes16(vm.parseJsonBytes(json, ".memory.turn"));
        m.refBlock = uint64(vm.parseJsonUint(json, ".memory.refBlock"));
        m.bodyHash = vm.parseJsonBytes32(json, ".memory.bodyHash");
        m.bodyLen = uint32(vm.parseJsonUint(json, ".memory.bodyLen"));
    }

    function test_memoryVectorsAndTypeScriptSignatureAnchor() public {
        MemoryAnchor.Memory memory m = _memory();
        address at = vm.parseJsonAddress(json, ".memoryAnchor");
        LaneRegistry reg = new LaneRegistry(owner);
        address submitter = makeAddr("submitter");
        deployCodeTo("MemoryAnchor.sol:MemoryAnchor", abi.encode(owner, reg, m.acct, submitter), at);
        MemoryAnchor anchorC = MemoryAnchor(at);

        assertEq(anchorC.hashMemory(m), vm.parseJsonBytes32(json, ".memory.structHash"), "struct hash");
        assertEq(anchorC.domainSeparator(), vm.parseJsonBytes32(json, ".memory.domainSeparator"), "domain");
        bytes32 digest = vm.parseJsonBytes32(json, ".memory.digest");
        assertEq(anchorC.digestOf(m), digest, "digest");
        bytes memory sig = vm.parseJsonBytes(json, ".memory.signature");
        assertEq(ECDSA.recover(digest, sig), signer, "recover");

        vm.prank(owner);
        reg.addLaneKey(ILaneRegistry.Lane.Agent, signer);
        vm.roll(m.refBlock + 1);
        vm.prank(submitter);
        anchorC.anchor(m, sig, "bafyvector");
        (address got,,,) = anchorC.anchorOf(m.id);
        assertEq(got, signer);
    }

    function test_ledgerVectorsAndTypeScriptSignatureAddsPayee() public {
        address at = vm.parseJsonAddress(json, ".tyrellLedger");
        LaneRegistry reg = new LaneRegistry(owner);
        deployCodeTo("TyrellLedger.sol:TyrellLedger", abi.encode(reg), at);
        TyrellLedger ledger = TyrellLedger(at);
        assertEq(ledger.domainSeparator(), vm.parseJsonBytes32(json, ".ledgerDomainSeparator"), "ledger domain");

        ITyrellLedger.Payee memory p = ITyrellLedger.Payee({
            addr: vm.parseJsonAddress(json, ".addPayee.addr"),
            token: vm.parseJsonAddress(json, ".addPayee.token"),
            capPerTx: uint128(vm.parseJsonUint(json, ".addPayee.capPerTx")),
            capPerDay: uint128(vm.parseJsonUint(json, ".addPayee.capPerDay")),
            label: vm.parseJsonString(json, ".addPayee.label"),
            active: false,
            suspended: false
        });
        bytes32 payeeId = vm.parseJsonBytes32(json, ".addPayee.payeeId");
        uint256 nonce = vm.parseJsonUint(json, ".addPayee.nonce");
        uint64 deadline = uint64(vm.parseJsonUint(json, ".addPayee.deadline"));
        assertEq(
            ledger.hashAddPayee(p, payeeId, nonce, deadline),
            vm.parseJsonBytes32(json, ".addPayee.structHash"),
            "AddPayee"
        );

        vm.prank(owner);
        reg.addLaneKey(ILaneRegistry.Lane.User, signer);
        vm.warp(deadline - 60);
        ledger.addPayee(p, payeeId, nonce, deadline, vm.parseJsonBytes(json, ".addPayee.signature"));
        assertEq(ledger.payee(payeeId).addr, p.addr);
    }

    function test_otherLedgerTypehashes() public {
        TyrellLedger ledger = new TyrellLedger(new LaneRegistry(owner));
        bytes32 seedHash = keccak256(
            bytes.concat(
                abi.encode(
                    ledger.SEED_QUARANTINE_TYPEHASH(),
                    uint8(vm.parseJsonUint(json, ".seedQuarantine.seedType")),
                    vm.parseJsonBytes32(json, ".seedQuarantine.seedValue"),
                    uint64(vm.parseJsonUint(json, ".seedQuarantine.fromBlock")),
                    uint64(vm.parseJsonUint(json, ".seedQuarantine.toBlock"))
                ),
                abi.encode(
                    keccak256(bytes(vm.parseJsonString(json, ".seedQuarantine.reasonCid"))),
                    vm.parseJsonUint(json, ".seedQuarantine.nonce"),
                    uint64(vm.parseJsonUint(json, ".seedQuarantine.deadline"))
                )
            )
        );
        assertEq(seedHash, vm.parseJsonBytes32(json, ".seedQuarantine.structHash"), "SeedQuarantine");

        bytes32 releaseHash = keccak256(
            abi.encode(
                ledger.RELEASE_QUARANTINE_TYPEHASH(),
                vm.parseJsonUint(json, ".releaseQuarantine.seedId"),
                keccak256(bytes(vm.parseJsonString(json, ".releaseQuarantine.reasonCid"))),
                vm.parseJsonUint(json, ".releaseQuarantine.nonce"),
                uint64(vm.parseJsonUint(json, ".releaseQuarantine.deadline"))
            )
        );
        assertEq(releaseHash, vm.parseJsonBytes32(json, ".releaseQuarantine.structHash"), "ReleaseQuarantine");

        bytes32 suspendHash = keccak256(
            abi.encode(
                ledger.SUSPEND_PAYEE_TYPEHASH(),
                vm.parseJsonBytes32(json, ".suspendPayee.payeeId"),
                vm.parseJsonUint(json, ".suspendPayee.seedId"),
                vm.parseJsonUint(json, ".suspendPayee.nonce"),
                uint64(vm.parseJsonUint(json, ".suspendPayee.deadline"))
            )
        );
        assertEq(suspendHash, vm.parseJsonBytes32(json, ".suspendPayee.structHash"), "SuspendPayee");

        bytes32 removeHash = keccak256(
            abi.encode(
                ledger.REMOVE_PAYEE_TYPEHASH(),
                vm.parseJsonBytes32(json, ".removePayee.payeeId"),
                vm.parseJsonUint(json, ".removePayee.nonce"),
                uint64(vm.parseJsonUint(json, ".removePayee.deadline"))
            )
        );
        assertEq(removeHash, vm.parseJsonBytes32(json, ".removePayee.structHash"), "RemovePayee");

        bytes32 reinstateHash = keccak256(
            abi.encode(
                ledger.REINSTATE_PAYEE_TYPEHASH(),
                vm.parseJsonBytes32(json, ".reinstatePayee.payeeId"),
                vm.parseJsonUint(json, ".reinstatePayee.nonce"),
                uint64(vm.parseJsonUint(json, ".reinstatePayee.deadline"))
            )
        );
        assertEq(reinstateHash, vm.parseJsonBytes32(json, ".reinstatePayee.structHash"), "ReinstatePayee");
    }

    /// The agents network's typed data (registration and rotation consent, agent-to-agent messages) as signed by
    /// the TypeScript core package. The TypeScript registration signature registers an agent for real.
    function test_agentVectorsAndTypeScriptConsentRegisters() public {
        address agentKey = vm.parseJsonAddress(json, ".agentKey");
        address human = vm.parseJsonAddress(json, ".registerAgent.human");
        uint64 deadline = uint64(vm.parseJsonUint(json, ".registerAgent.deadline"));
        TestQieId qie = new TestQieId();
        address regAt = vm.parseJsonAddress(json, ".agentRegistry");
        deployCodeTo("AgentRegistry.sol:AgentRegistry", abi.encode(IQieId(address(qie))), regAt);
        AgentRegistry reg = AgentRegistry(regAt);

        bytes32 regDigest = vm.parseJsonBytes32(json, ".registerAgent.digest");
        assertEq(reg.registrationDigest(human, agentKey, deadline), regDigest, "RegisterAgent digest");
        bytes memory regSig = vm.parseJsonBytes(json, ".registerAgent.signature");
        assertEq(ECDSA.recover(regDigest, regSig), agentKey, "RegisterAgent signer");

        bytes32 rotDigest = vm.parseJsonBytes32(json, ".rotateAgentKey.digest");
        assertEq(
            reg.rotationDigest(vm.parseJsonUint(json, ".rotateAgentKey.agentId"), human, agentKey, deadline), rotDigest, "RotateAgentKey digest"
        );
        assertEq(ECDSA.recover(rotDigest, vm.parseJsonBytes(json, ".rotateAgentKey.signature")), agentKey, "RotateAgentKey signer");

        // the TypeScript consent registers the agent
        vm.startPrank(human);
        qie.claim("vector.qie");
        reg.bindQieId("vector.qie");
        vm.warp(deadline - 60);
        uint256 id = reg.registerAgent(
            IAgentRegistry.NewAgent({
                key: agentKey,
                token: makeAddr("token"),
                label: "vector",
                metaHash: bytes32(0),
                permissions: 1,
                perTxLimit: 1,
                dailyLimit: 1,
                anyPayee: false
            }),
            deadline,
            regSig
        );
        vm.stopPrank();
        assertEq(reg.agent(id).key, agentKey);

        address netAt = vm.parseJsonAddress(json, ".agentNetwork");
        AgentNetwork.Params memory p = AgentNetwork.Params({
            arbiter: makeAddr("arbiter"),
            minBond: 1,
            reportBond: 1,
            contestWindow: 1,
            ruleWindow: 1,
            slashBps: 1,
            banAfter: 1
        });
        deployCodeTo("AgentNetwork.sol:AgentNetwork", abi.encode(reg, IERC20(makeAddr("bond")), owner, p), netAt);
        AgentNetwork net = AgentNetwork(netAt);
        bytes32 msgDigest = vm.parseJsonBytes32(json, ".agentMessage.digest");
        assertEq(
            net.messageDigest(
                vm.parseJsonUint(json, ".agentMessage.fromAgent"),
                vm.parseJsonUint(json, ".agentMessage.toAgent"),
                vm.parseJsonBytes32(json, ".agentMessage.bodyHash"),
                vm.parseJsonUint(json, ".agentMessage.nonce"),
                uint64(vm.parseJsonUint(json, ".agentMessage.deadline"))
            ),
            msgDigest,
            "AgentMessage digest"
        );
        assertEq(ECDSA.recover(msgDigest, vm.parseJsonBytes(json, ".agentMessage.signature")), agentKey, "AgentMessage signer");
    }
}
