# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |

## Report a vulnerability

Use [GitHub's private vulnerability reporting](https://github.com/yudikubota/chaincannon/security/advisories/new). Do not open a public issue. Include a description, reproduction steps, and potential impact. We aim to acknowledge reports within seven days.

## Scope and handling

`@chaincannon/core` is a production transaction sending library. Private keys enter through the signer helper, remain in its closure, and are never logged. RPC URL credentials are reduced to `protocol://host` in errors, events, and reports.

Signed raw transactions can appear in `CloseResult.unresolved`, `beforeBroadcast` checkpoints, and `TransactionStore` records. Treat them as sensitive: they can be replayed until mined. Give each wallet one owning process, and use throwaway testnet keys for testing.

Human approval of every automated release depends on the repository settings in [CONTRIBUTING.md](CONTRIBUTING.md#releasing-core).
