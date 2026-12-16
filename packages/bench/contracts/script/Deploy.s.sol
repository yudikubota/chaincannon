// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {SimpleMintToken} from "../src/SimpleMintToken.sol";

contract Deploy is Script {
    function run() external {
        uint256 deployerKey = vm.envUint("DEPLOYER_KEY");

        vm.startBroadcast(deployerKey);
        SimpleMintToken token = new SimpleMintToken();
        vm.stopBroadcast();

        console.log("SimpleMintToken deployed at:", address(token));
        console.log("Network chain ID:", block.chainid);
        console.log("Set in .env: CONTRACT_ADDRESS=%s", address(token));
    }
}
