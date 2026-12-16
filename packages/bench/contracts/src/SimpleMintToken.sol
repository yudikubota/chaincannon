// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";

/// @title SimpleMintToken
/// @notice Permissionless ERC-721 token for ChainCannon minting benchmarks.
///         1 transaction = 1 token, no supply cap, no access control.
contract SimpleMintToken is ERC721 {
    uint256 private _nextTokenId;

    constructor() ERC721("ChainCannon Test", "CCT") {}

    /// @notice Mints one token to the caller. No payment required.
    function mint() external {
        uint256 tokenId = ++_nextTokenId;
        _mint(msg.sender, tokenId);
    }

    /// @notice Returns the total number of tokens minted so far.
    function totalSupply() external view returns (uint256) {
        return _nextTokenId;
    }
}
