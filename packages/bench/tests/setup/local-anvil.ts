/**
 * Setup phase for local Anvil tests.
 *
 * Builds the Foundry artifacts and deploys the helper contracts into Anvil
 * before the manual test suite runs.
 *
 * Usage:
 *   pnpm test:setup:anvil
 */
import { setupLocalAnvilContracts } from "./local-anvil-setup.js";

await setupLocalAnvilContracts();
