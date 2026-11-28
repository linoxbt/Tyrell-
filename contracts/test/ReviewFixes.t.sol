// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AgentsBase} from "./AgentsBase.t.sol";
import {AgentNetwork} from "../src/AgentNetwork.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {IAgentRegistry} from "../src/interfaces/IAgentRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Regression tests for the independent contracts review: each exploit it demonstrated no longer works.
contract ReviewFixesTest is AgentsBase {
    function _ev() internal pure returns (bytes32) {
        return keccak256("evidence");
    }

    function _file(address reporter, uint256 agentId) internal returns (uint256 id) {
        vm.prank(reporter);
        id = net.fileReport(agentId, 1, _ev(), "ipfs://evidence");
    }

    // ================================================================ 1. default judgment

    /// Review #1: an agent whose human never contests is still judged: the arbiter rules after the contest
    /// window, slashes, and three upheld rulings ban it. Its bond is then frozen.
    function test_neverContestingNoLongerAvoidsTheArbiter() public {
        vm.prank(bob);
        net.bond(b1, 30e6);
        address[3] memory rs = [owner, carol, dave];
        uint256 bobBond = 30e6;
        for (uint256 i; i < 3; ++i) {
            uint256 id = _file(rs[i], b1);
            // inside the contest window the arbiter waits for the accused
            vm.expectRevert(AgentNetwork.WindowOpen.selector);
            vm.prank(arbiter);
            net.resolve(id, true);
            vm.warp(block.timestamp + WINDOW + 1);
            uint256 before = usd.balanceOf(rs[i]);
            uint256 slash = (bobBond * 2_000) / 10_000;
            vm.prank(arbiter);
            net.resolve(id, true);
            bobBond -= slash;
            // the reporter: their own bond back and the slash (there was no contest bond)
            assertEq(usd.balanceOf(rs[i]) - before, REPORT_BOND + slash);
            assertEq(uint8(net.report(id).status), uint8(AgentNetwork.ReportStatus.Upheld));
        }
        assertEq(net.bondOf(b1), bobBond);
        assertTrue(agents.banned(b1));
        assertEq(net.reputation(b1), 0);
        uint256 left = net.bondOf(b1);
        vm.expectRevert(abi.encodeWithSelector(AgentNetwork.Banned.selector, b1));
        vm.prank(bob);
        net.requestWithdrawal(b1, left);
    }

    /// A default judgment has its own window: after the contest window plus `ruleWindow` the report can only
    /// close as uncontested (bond refunded, no slash, no ban).
    function test_defaultJudgmentWindowCloses() public {
        vm.prank(bob);
        net.bond(b1, 20e6);
        uint256 id = _file(carol, b1);
        vm.warp(block.timestamp + WINDOW + RULE + 1);
        vm.expectRevert(AgentNetwork.WindowClosed.selector);
        vm.prank(arbiter);
        net.resolve(id, true);
        net.finalize(id);
        assertEq(net.bondOf(b1), 20e6);
        vm.expectRevert(AgentNetwork.WrongStatus.selector);
        vm.prank(arbiter);
        net.resolve(id, true);
    }

    /// A default dismissal costs the reporter their bond (to the accused) and counts as a false report.
    function test_defaultDismissalCostsTheReporter() public {
        uint256 bob0 = usd.balanceOf(bob);
        uint256 carol0 = usd.balanceOf(carol);
        uint256 id = _file(carol, b1);
        vm.warp(block.timestamp + WINDOW + 1);
        vm.prank(arbiter);
        net.resolve(id, false);
        assertEq(usd.balanceOf(bob) - bob0, REPORT_BOND);
        assertEq(carol0 - usd.balanceOf(carol), REPORT_BOND);
        assertEq(net.falseReports(carol), 1);
        assertEq(uint8(net.report(id).status), uint8(AgentNetwork.ReportStatus.Dismissed));
    }

    // ================================================================ 2. griefing

    /// Review #2: reporters the arbiter dismissed `MAX_FALSE_REPORTS` times can't report any more.
    function test_falseReportersAreCutOff() public {
        for (uint256 i; i < net.MAX_FALSE_REPORTS(); ++i) {
            uint256 id = _file(carol, b1);
            vm.warp(block.timestamp + WINDOW + 1);
            vm.prank(arbiter);
            net.resolve(id, false);
            vm.warp(block.timestamp + WINDOW + 1); // cooldown
        }
        vm.expectRevert(AgentNetwork.TooManyFalseReports.selector);
        vm.prank(carol);
        net.fileReport(b1, 1, _ev(), "");
    }

    /// Review #2: chaining reports can't lock a bond forever. Reports filed once the withdrawal is ready do not
    /// block it; the ones filed before resolve within contestWindow + ruleWindow.
    function test_chainedReportsCannotLockABond() public {
        vm.prank(bob);
        net.bond(b1, 30e6);
        vm.prank(bob);
        net.requestWithdrawal(b1, 30e6);
        uint256 first = _file(carol, b1); // before the withdrawal is ready: blocks it
        vm.warp(block.timestamp + WINDOW); // the withdrawal is ready now
        uint256 late = _file(dave, b1); // filed after: does not block
        assertEq(net.lateOpenReports(b1), 1);
        vm.expectRevert(abi.encodeWithSelector(AgentNetwork.OpenReports.selector, b1));
        vm.prank(bob);
        net.withdrawBond(b1);
        // the blocking report closes (here: nobody rules, it closes as uncontested)
        vm.warp(net.report(first).filedAt + WINDOW + RULE + 1);
        net.finalize(first);
        assertEq(net.openReports(b1), 1); // the late one is still open
        uint256 before = usd.balanceOf(bob);
        vm.prank(bob);
        net.withdrawBond(b1);
        assertEq(usd.balanceOf(bob) - before, 30e6);
        // the late report still closes normally
        vm.warp(net.report(late).filedAt + WINDOW + RULE + 1);
        net.finalize(late);
        assertEq(net.openReports(b1), 0);
        assertEq(net.lateOpenReports(b1), 0);
    }

    /// A report that was late for one withdrawal blocks the next one (the epoch moves on cancel or request).
    function test_lateReportsBlockTheNextWithdrawal() public {
        vm.prank(bob);
        net.bond(b1, 30e6);
        vm.prank(bob);
        net.requestWithdrawal(b1, 10e6);
        vm.warp(block.timestamp + WINDOW);
        uint256 late = _file(carol, b1);
        assertEq(net.lateOpenReports(b1), 1);
        vm.prank(bob);
        net.cancelWithdrawal(b1);
        assertEq(net.lateOpenReports(b1), 0);
        vm.prank(bob);
        net.requestWithdrawal(b1, 10e6);
        vm.warp(block.timestamp + WINDOW);
        vm.expectRevert(abi.encodeWithSelector(AgentNetwork.OpenReports.selector, b1));
        vm.prank(bob);
        net.withdrawBond(b1);
        vm.warp(net.report(late).filedAt + WINDOW + RULE + 1);
        net.finalize(late); // closing an old-epoch late report doesn't touch the new count
        assertEq(net.lateOpenReports(b1), 0);
        vm.prank(bob);
        net.withdrawBond(b1);
        assertEq(net.bondOf(b1), 20e6);
    }

    /// A late report can still slash what is left while the withdrawal waits.
    function test_lateReportsStillSlash() public {
        vm.prank(bob);
        net.bond(b1, 30e6);
        vm.prank(bob);
        net.requestWithdrawal(b1, 10e6);
        vm.warp(block.timestamp + WINDOW);
        uint256 late = _file(carol, b1);
        vm.prank(bob);
        net.contest(late);
        vm.prank(arbiter);
        net.resolve(late, true);
        assertEq(net.bondOf(b1), 24e6); // 20% of 30
    }

    // ================================================================ 3. ban evasion

    /// Review #3: a ban can't be shed: the banned agent's bond is frozen, and its human (and their QIE ID)
    /// registers no new agent until the arbiter lifts the ban, even after revoking the banned one.
    function test_banCannotBeShedWithANewAgent() public {
        vm.prank(bob);
        net.bond(b1, 30e6);
        address[3] memory rs = [owner, carol, dave];
        for (uint256 i; i < 3; ++i) {
            uint256 id = _file(rs[i], b1);
            vm.prank(bob);
            net.contest(id);
            vm.prank(arbiter);
            net.resolve(id, true);
        }
        assertTrue(agents.banned(b1));
        assertEq(agents.bannedAgentsOf(bob), 1);
        uint256 left = net.bondOf(b1);
        vm.expectRevert(abi.encodeWithSelector(AgentNetwork.Banned.selector, b1));
        vm.prank(bob);
        net.requestWithdrawal(b1, left);
        vm.prank(bob);
        agents.revokeAgent(b1, "bye");
        (, uint256 pk) = makeAddrAndKey("fresh");
        uint64 dl = uint64(block.timestamp + 1 hours);
        IAgentRegistry.NewAgent memory n = _spec(vm.addr(pk), ALL, 50e6, 50e6, true);
        bytes memory sig = _regSig(pk, bob, dl);
        vm.expectRevert(abi.encodeWithSelector(IAgentRegistry.HumanHasBannedAgent.selector, bob));
        vm.prank(bob);
        agents.registerAgent(n, dl, sig);

        // moving the QIE ID to a fresh address doesn't help either
        address bob2 = makeAddr("bob2");
        vm.prank(bob);
        qie.transferName("bob.qie", bob2);
        vm.prank(bob2);
        agents.bindQieId("bob.qie");
        (, uint256 pk2) = makeAddrAndKey("fresh2");
        bytes memory sig2 = _regSig(pk2, bob2, dl);
        IAgentRegistry.NewAgent memory n2 = _spec(vm.addr(pk2), ALL, 50e6, 50e6, true);
        vm.expectRevert(abi.encodeWithSelector(IAgentRegistry.HumanHasBannedAgent.selector, bob2));
        vm.prank(bob2);
        agents.registerAgent(n2, dl, sig2);

        // an appeal granted (also for a revoked agent) lifts it: registration and the bond work again
        vm.prank(arbiter);
        net.unban(b1, "appeal granted");
        assertEq(agents.bannedAgentsOf(bob), 0);
        vm.prank(bob2);
        agents.registerAgent(n2, dl, sig2);
        vm.prank(bob);
        net.requestWithdrawal(b1, left);
        vm.warp(block.timestamp + WINDOW);
        uint256 before = usd.balanceOf(bob);
        vm.prank(bob);
        net.withdrawBond(b1);
        assertEq(usd.balanceOf(bob) - before, left);
    }

    /// Banning or unbanning twice changes nothing (the counters stay right).
    function test_banIsIdempotent() public {
        vm.startPrank(address(net));
        agents.ban(b1);
        agents.ban(b1);
        assertEq(agents.bannedAgentsOf(bob), 1);
        agents.unban(b1);
        agents.unban(b1);
        assertEq(agents.bannedAgentsOf(bob), 0);
        vm.stopPrank();
    }

    // ================================================================ 4. reputation farming

    function _dealPair() internal {
        vm.prank(bob);
        net.bond(b1, MIN_BOND);
        vm.prank(owner);
        net.bond(a1, MIN_BOND);
        bytes32[] memory p = new bytes32[](1);
        p[0] = bytes32(b1);
        vm.prank(owner);
        agents.setPayees(a1, p, true);
        vm.prank(owner);
        agents.setLimits(a1, 50e6, 50e6);
        vm.prank(owner);
        agents.setQuota(address(usd), 50e6);
    }

    function _deal(uint256 amount) internal {
        vm.prank(owner);
        uint256 d = net.openDeal(a1, b1, address(usd), amount, bytes32(0), uint64(block.timestamp + 1));
        vm.prank(owner);
        net.confirmDeal(d);
    }

    /// Review #4: dust deals earn no reputation.
    function test_dustDealsEarnNoReputation() public {
        _dealPair();
        for (uint256 i; i < 30; ++i) _deal(1);
        assertEq(net.record(b1).dealsCompleted, 30);
        assertEq(net.record(b1).dealsCredited, 0);
        assertEq(net.reputation(a1), 520); // 500 + the bond, nothing from the deals
        assertEq(net.reputation(b1), 520);
    }

    /// Review #4: real deals count, but only `MAX_CREDITS_PER_PAIR` per pair of humans.
    function test_dealCreditIsCappedPerPair() public {
        _dealPair();
        for (uint256 i; i < 5; ++i) _deal(REPORT_BOND);
        assertEq(net.record(b1).dealsCredited, net.MAX_CREDITS_PER_PAIR());
        assertEq(net.reputation(b1), 520 + 10 * net.MAX_CREDITS_PER_PAIR());
    }

    // ================================================================ 6. network handover

    /// Review #6: the network can be replaced: its council proposes, anyone completes it after the delay, and
    /// from then on only the new network can ban.
    function test_councilCanHandOverTheNetwork() public {
        AgentNetwork next = new AgentNetwork(agents, IERC20(address(usd)), council, _params());
        vm.expectRevert(IAgentRegistry.OnlyNetwork.selector);
        vm.prank(bob);
        agents.proposeNetwork(address(next));
        vm.expectRevert(abi.encodeWithSelector(IAgentRegistry.BadKey.selector, address(net)));
        vm.prank(council);
        agents.proposeNetwork(address(net));
        vm.expectRevert(IAgentRegistry.NoNetworkProposal.selector);
        agents.acceptNetwork();

        vm.prank(council);
        agents.proposeNetwork(address(next));
        assertEq(agents.pendingNetwork(), address(next));
        vm.expectRevert(IAgentRegistry.NetworkProposalNotReady.selector);
        agents.acceptNetwork();
        // the council can change its mind
        vm.expectRevert(IAgentRegistry.OnlyNetwork.selector);
        vm.prank(bob);
        agents.cancelNetworkProposal();
        vm.prank(council);
        agents.cancelNetworkProposal();
        vm.expectRevert(IAgentRegistry.NoNetworkProposal.selector);
        vm.prank(council);
        agents.cancelNetworkProposal();

        vm.prank(council);
        agents.proposeNetwork(address(next));
        vm.warp(block.timestamp + agents.NETWORK_HANDOVER_DELAY());
        agents.acceptNetwork();
        assertEq(agents.network(), address(next));
        assertEq(agents.pendingNetwork(), address(0));
        vm.expectRevert(IAgentRegistry.OnlyNetwork.selector);
        vm.prank(address(net));
        agents.ban(b1);
        vm.prank(address(next));
        agents.ban(b1);
        assertTrue(agents.banned(b1));
        // the deployer's one-time link is spent
        vm.expectRevert(IAgentRegistry.NetworkAlreadySet.selector);
        agents.setNetwork(address(next));
    }

    function test_noProposalBeforeANetworkExists() public {
        AgentRegistry fresh = new AgentRegistry(qie);
        vm.expectRevert(IAgentRegistry.OnlyNetwork.selector);
        fresh.proposeNetwork(address(net));
    }

    // ================================================================ 5. caps reset at UTC midnight

    /// Review #5 (documented, not changed): caps are per UTC calendar day, so a leaked signer can spend one
    /// day's cap just before midnight and the next day's just after. Never more: `tyrell check caps` judges
    /// that two-day worst case.
    function test_capsResetAtUtcMidnightAndNoMore() public {
        vm.prank(owner);
        vault.setAgentRegistry(IAgentRegistry(address(0)));
        vm.warp(2 days - 1);
        vm.prank(vaultSigner);
        vault.pay(LANDLORD, address(usd), 5e6, bytes16(uint128(1)));
        vm.expectRevert(abi.encodeWithSignature("NotPayable(bytes32)", bytes32("OVER_DAILY_CAP")));
        vm.prank(vaultSigner);
        vault.pay(LANDLORD, address(usd), 1, bytes16(uint128(2)));
        vm.warp(2 days);
        vm.prank(vaultSigner);
        vault.pay(LANDLORD, address(usd), 5e6, bytes16(uint128(3)));
        assertEq(usd.balanceOf(landlord), 10e6); // two days' caps, seconds apart
        vm.expectRevert(abi.encodeWithSignature("NotPayable(bytes32)", bytes32("OVER_DAILY_CAP")));
        vm.prank(vaultSigner);
        vault.pay(LANDLORD, address(usd), 1, bytes16(uint128(4)));
    }

    // ================================================================ edges

    /// A ban that lands while a withdrawal waits freezes it too.
    function test_aBanFreezesAWithdrawalAlreadyRequested() public {
        vm.prank(bob);
        net.bond(b1, 30e6);
        vm.prank(bob);
        net.requestWithdrawal(b1, 10e6);
        vm.prank(address(net));
        agents.ban(b1);
        vm.warp(block.timestamp + WINDOW);
        vm.expectRevert(abi.encodeWithSelector(AgentNetwork.Banned.selector, b1));
        vm.prank(bob);
        net.withdrawBond(b1);
    }

    /// A closed report can't be ruled on again, contested or not.
    function test_noSecondRuling() public {
        uint256 id = _file(carol, b1);
        vm.warp(block.timestamp + WINDOW + 1);
        vm.prank(arbiter);
        net.resolve(id, false);
        vm.expectRevert(AgentNetwork.WrongStatus.selector);
        vm.prank(arbiter);
        net.resolve(id, true);
    }

    /// Deals: only a delivered deal can be disputed; a completed one can't be cancelled.
    function test_dealStateGuards() public {
        _dealPair();
        vm.prank(owner);
        uint256 d = net.openDeal(a1, b1, address(usd), REPORT_BOND, bytes32(0), uint64(block.timestamp + 1 days));
        vm.expectRevert(AgentNetwork.WrongStatus.selector);
        vm.prank(owner);
        net.disputeDeal(d);
        vm.prank(owner);
        net.confirmDeal(d);
        vm.expectRevert(AgentNetwork.WrongStatus.selector);
        vm.prank(bob);
        net.cancelDeal(d);
    }
}
