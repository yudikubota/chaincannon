// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Minimal mint counter for ChainCannon e2e tests.
/// Compile with: forge inspect MintCounter.sol:MintCounter bytecode --root packages/core/tests/e2e/contracts --contracts .
contract MintCounter {
    uint256 public totalSupply;
    mapping(address => bool) public minted;

    function mintOnce() external {
        require(!minted[msg.sender], "already minted");
        minted[msg.sender] = true;
        totalSupply += 1;
    }

    function mint() external {
        totalSupply += 1;
    }

    function fail() external pure {
        revert("intentional revert");
    }
}
