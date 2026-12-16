// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Records every mint, including duplicate operation IDs, for the manual soak.
contract SoakMintCounter {
    uint256 public totalSupply;
    mapping(uint256 => uint256) public mintCount;

    event Minted(uint256 indexed id, address indexed minter);

    function mint(uint256 id) external {
        mintCount[id] += 1;
        totalSupply += 1;
        emit Minted(id, msg.sender);
    }
}
