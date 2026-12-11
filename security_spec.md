# Security Specification (`security_spec.md`)

## 1. Data Invariants
1. Every document under `/users/{userId}` belongs strictly to `request.auth.uid == userId` with `request.auth.token.email_verified == true`.
2. Users cannot read, list, create, update, or delete another user's profile, settings, conversations, messages, or usage logs.
3. No document accepts shadow/ghost fields (`role`, `isAdmin`, `quotaBypass`, etc.)—all writes enforce `keys().hasOnly(...)` and `affectedKeys().hasOnly(...)`.
4. All server timestamps (`createdAt`, `updatedAt`) MUST equal `request.time`; `createdAt`, `uid`, `userId`, `id`, `conversationId`, and `sender` are immutable after creation.
5. Every message under `/users/{userId}/conversations/{conversationId}/messages/{messageId}` requires the parent conversation document to exist (`exists(...)` or `existsAfter(...)` in a batch) and belong to `request.auth.uid`.
6. Usage logs are append-only (`update` and `delete` forbidden).
7. Every ID matches `^[a-zA-Z0-9_-]+$` and length `<= 128`, and every string and array enforces strict size limits.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unauthenticated read/write** to `/users/u1`: denied (`request.auth == null`).
2. **Unverified email write** (`email_verified: false`) to `/users/u1`: denied.
3. **Cross-tenant profile read** (`u2` reads `/users/u1`): denied.
4. **Shadow field injection** on user create (`isAdmin: true`): denied via `hasOnly`.
5. **Identity spoofing** (`userId: "other_uid"` inside `/users/u1/conversations/c1`): denied.
6. **ID poisoning** (1,500-char or `/` containing `conversationId` or `messageId`): denied by `isValidId()`.
7. **Forged client timestamp** (`createdAt: Timestamp(2020-01-01)` instead of `request.time`): denied.
8. **Immutable field tampering** (changing `createdAt` or `sender` on message update): denied.
9. **Orphaned message write** (creating a message when parent `/conversations/missing` does not exist): denied by Master Gate.
10. **Payload bloat / Denial-of-Wallet** (`text` > 16,000 chars or `sources` array > 8 items): denied.
11. **Invalid enum poisoning** (`voiceType: "robot"` or `characterForm: "admin"`): denied.
12. **Usage log mutation** (updating or deleting `/users/u1/usageLogs/log1`): denied.
