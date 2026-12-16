// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {SimpleMintToken} from "../src/SimpleMintToken.sol";

contract SimpleMintTokenTest is Test {
    SimpleMintToken token;

    function setUp() public {
        token = new SimpleMintToken();
    }

    function test_nameAndSymbol() public view {
        assertEq(token.name(), "ChainCannon Test");
        assertEq(token.symbol(), "CCT");
    }

    function test_mintAssignsTokenToCaller() public {
        address alice = makeAddr("alice");
        vm.prank(alice);
        token.mint();

        assertEq(token.ownerOf(1), alice);
        assertEq(token.balanceOf(alice), 1);
    }

    function test_tokenIdIncrementsSequentially() public {
        address alice = makeAddr("alice");
        vm.startPrank(alice);
        token.mint();
        token.mint();
        token.mint();
        vm.stopPrank();

        assertEq(token.ownerOf(1), alice);
        assertEq(token.ownerOf(2), alice);
        assertEq(token.ownerOf(3), alice);
    }

    function test_multipleWalletsCanMintIndependently() public {
        address alice = makeAddr("alice");
        address bob = makeAddr("bob");
        address carol = makeAddr("carol");

        vm.prank(alice);
        token.mint();
        vm.prank(bob);
        token.mint();
        vm.prank(carol);
        token.mint();

        assertEq(token.ownerOf(1), alice);
        assertEq(token.ownerOf(2), bob);
        assertEq(token.ownerOf(3), carol);
        assertEq(token.balanceOf(alice), 1);
        assertEq(token.balanceOf(bob), 1);
        assertEq(token.balanceOf(carol), 1);
    }

    function test_totalSupplyTracksCorrectly() public {
        assertEq(token.totalSupply(), 0);

        token.mint();
        assertEq(token.totalSupply(), 1);

        token.mint();
        assertEq(token.totalSupply(), 2);
    }

    function test_noSupplyCap() public {
        // Mint a large number of tokens — should never revert
        for (uint256 i = 0; i < 100; i++) {
            token.mint();
        }
        assertEq(token.totalSupply(), 100);
    }

    function test_anyAddressCanMint() public {
        // No access control: a random address can mint without approval
        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        token.mint();
        assertEq(token.ownerOf(1), stranger);
    }
}
