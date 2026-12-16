// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ChainCannonTests
/// @notice Small helper contract for transaction lifecycle diagnostics.
///         It provides success, revert, and gas-burning entrypoints for manual and automated tests.
contract ChainCannonTests {
    error ForcedRevert(uint256 code);
    error ExternalCallFailed(address target, bytes returndata);
    error OddValueRejected(uint256 value);

    event Ping(address indexed caller, uint256 indexed value, uint256 callCount);
    event GasBurned(address indexed caller, uint256 iterations, uint256 total);

    uint256 public callCount;
    uint256 public storedValue;
    address public lastCaller;

    function ping(uint256 value) external returns (uint256 nextCount) {
        lastCaller = msg.sender;
        storedValue = value;
        nextCount = ++callCount;

        emit Ping(msg.sender, value, nextCount);
    }

    function setValue(uint256 value) external {
        lastCaller = msg.sender;
        storedValue = value;
        ++callCount;
    }

    function revertAlways() external pure {
        revert ForcedRevert(1);
    }

    function revertWithReason() external pure {
        revert("ChainCannon test revert");
    }

    function revertWithCustomError(uint256 code) external pure {
        revert ForcedRevert(code);
    }

    function revertAfterWrite(uint256 value) external {
        lastCaller = msg.sender;
        storedValue = value;
        ++callCount;
        revert ForcedRevert(value);
    }

    function failIfOdd(uint256 value) external pure returns (uint256) {
        if (value % 2 == 1) revert OddValueRejected(value);
        return value;
    }

    function burnGas(uint256 iterations) external returns (uint256 total) {
        for (uint256 i = 0; i < iterations; ++i) {
            total += i;
        }

        emit GasBurned(msg.sender, iterations, total);
    }

    function callAndBubble(address target, bytes calldata data) external returns (bytes memory result) {
        (bool ok, bytes memory returndata) = target.call(data);
        if (!ok) revert ExternalCallFailed(target, returndata);
        return returndata;
    }
}
