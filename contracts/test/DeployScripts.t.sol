// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {DeployNetwork} from "../script/DeployNetwork.s.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {AgentNetwork} from "../src/AgentNetwork.sol";

/// @dev The deploy scripts without their deployment files (so a test never touches contracts/deployments).
contract DeployNoWrite is Deploy {
    function _write(Deployment memory, address, bytes32, bool) internal override {}
}

contract DeployNetworkNoWrite is DeployNetwork {
    function _write(AgentRegistry, AgentNetwork, address, address, address, uint256) internal override {}
}

/// @dev Both scripts, on a local chain and with QIE mainnet's guards. The scripts read the process
///      environment, so each script's cases run in order inside one test (tests run in parallel).
contract DeployScriptsTest is Test {
    address internal constant QUSDC = 0x3F43DA82eC9A4f5285F10FaF1F26EcA7319E5DA5;
    address internal constant QIE_ID = 0x8777d01d509D0eA71FB38F88F79867da558d5018;

    function test_deployCore() public {
        address owner = makeAddr("owner");
        vm.setEnv("OWNER", vm.toString(owner));
        vm.setEnv("SUBMITTER", vm.toString(makeAddr("submitter")));
        vm.setEnv("VAULT_SIGNER", vm.toString(makeAddr("signer")));
        vm.setEnv("TYRELL_ACCT", vm.toString(keccak256("acct")));

        // a local chain with no TOKEN: a test token, every role with the owner, nothing with the deployer
        Deploy.Deployment memory d = new DeployNoWrite().run();
        assertEq(d.registry.owner(), owner);
        assertEq(d.anchor.owner(), owner);
        assertTrue(d.vault.hasRole(d.vault.DEFAULT_ADMIN_ROLE(), owner));
        assertTrue(d.token != address(0) && d.token.code.length > 0);

        // QIE mainnet: QUSDC by default, and nothing else
        vm.chainId(1990);
        d = new DeployNoWrite().run();
        assertEq(d.token, QUSDC);
        vm.setEnv("TOKEN", vm.toString(makeAddr("not-qusdc")));
        DeployNoWrite s = new DeployNoWrite();
        vm.expectRevert(bytes("on QIE mainnet TOKEN must be QUSDC"));
        s.run();
        vm.setEnv("TOKEN", vm.toString(QUSDC));
        assertEq(new DeployNoWrite().run().token, QUSDC);

        vm.setEnv("OWNER", vm.toString(address(0)));
        s = new DeployNoWrite();
        vm.expectRevert(bytes("zero role"));
        s.run();
    }

    function test_deployNetwork() public {
        address arbiter = makeAddr("arbiter");
        vm.setEnv("ARBITER", vm.toString(arbiter));
        vm.setEnv("BOND_TOKEN", vm.toString(makeAddr("bond-token")));

        // a local chain: a test QIE ID store, ADMIN defaults to the arbiter, the two are linked
        (AgentRegistry registry, AgentNetwork network, address qieId) = new DeployNetworkNoWrite().run();
        assertEq(registry.network(), address(network));
        assertEq(address(network.registry()), address(registry));
        assertEq(network.owner(), arbiter);
        assertEq(network.arbiter(), arbiter);
        assertTrue(qieId.code.length > 0);

        // QIE mainnet: QUSDC bonds, the real QIE ID store, and a council that is a contract and not the arbiter
        vm.chainId(1990);
        address council = makeAddr("council");
        vm.setEnv("ADMIN", vm.toString(council)); // required on mainnet
        DeployNetworkNoWrite s = new DeployNetworkNoWrite();
        vm.expectRevert(bytes("on QIE mainnet: QUSDC bonds and the real QIE ID store only"));
        s.run(); // BOND_TOKEN is not QUSDC
        vm.setEnv("BOND_TOKEN", vm.toString(QUSDC));
        vm.setEnv("ADMIN", vm.toString(arbiter));
        s = new DeployNetworkNoWrite();
        vm.expectRevert(bytes("on QIE mainnet: ADMIN must be a multisig contract, not the arbiter"));
        s.run();
        vm.setEnv("ADMIN", vm.toString(council));
        s = new DeployNetworkNoWrite();
        vm.expectRevert(bytes("on QIE mainnet: ADMIN must be a multisig contract, not the arbiter"));
        s.run(); // an EOA
        vm.etch(council, hex"00");
        (registry, network, qieId) = new DeployNetworkNoWrite().run();
        assertEq(qieId, QIE_ID);
        assertEq(address(registry.qieIdStore()), QIE_ID);
        assertEq(address(network.bondToken()), QUSDC);
        assertEq(network.owner(), council);
        vm.setEnv("QIE_ID", vm.toString(makeAddr("fake-store")));
        s = new DeployNetworkNoWrite();
        vm.expectRevert(bytes("on QIE mainnet: QUSDC bonds and the real QIE ID store only"));
        s.run();

        // ALLOW_EOA_COUNCIL=1 (a deliberate mainnet deviation): a plain-account council, never the arbiter
        vm.setEnv("QIE_ID", vm.toString(QIE_ID));
        address eoa = makeAddr("eoa-council");
        vm.setEnv("ADMIN", vm.toString(eoa));
        s = new DeployNetworkNoWrite();
        vm.expectRevert(bytes("on QIE mainnet: ADMIN must be a multisig contract, not the arbiter"));
        s.run(); // without the flag, an EOA council is refused
        vm.setEnv("ALLOW_EOA_COUNCIL", "true");
        vm.setEnv("ADMIN", vm.toString(arbiter));
        s = new DeployNetworkNoWrite();
        vm.expectRevert(bytes("on QIE mainnet: ADMIN must be a multisig contract, not the arbiter"));
        s.run(); // the flag never allows the arbiter as its own council
        vm.setEnv("ADMIN", vm.toString(eoa));
        (registry, network, qieId) = new DeployNetworkNoWrite().run();
        assertEq(network.owner(), eoa);
        assertEq(network.arbiter(), arbiter);
        assertEq(registry.network(), address(network));
        vm.setEnv("ALLOW_EOA_COUNCIL", "false");
    }
}
