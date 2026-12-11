import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const rulesText = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
const blueprint = JSON.parse(
  fs.readFileSync(path.join(rootDir, "firebase-blueprint.json"), "utf8")
) as {
  entities: Record<string, unknown>;
  firestore: Record<string, { schema: { $ref: string }; description: string }>;
};

test("firestore.rules satisfies Eight Pillars and covers every blueprint collection", () => {
  assert.match(rulesText, /rules_version = '2';/);
  assert.match(rulesText, /match \/\{document=\*\*\} \{\s*allow read, write: if false;/);
  assert.match(rulesText, /request\.auth\.token\.email_verified == true/);
  assert.match(rulesText, /request\.time/);
  assert.match(rulesText, /affectedKeys\(\)\.hasOnly/);
  assert.match(rulesText, /isValidId\(/);

  // Every collection path in firebase-blueprint.json must be explicitly matched
  for (const collectionPath of Object.keys(blueprint.firestore)) {
    const tail = collectionPath.split("/").slice(-2).join("/");
    assert.ok(
      rulesText.includes(tail.split("{")[0]),
      `Expected firestore.rules to cover ${collectionPath}`
    );
  }
});

test("Dirty Dozen security assertions are enforced in rules source", () => {
  // 1-3: Unauth, unverified email, cross-tenant isolation
  assert.match(rulesText, /function isOwner\(userId\) \{\s*return isVerifiedUser\(\) && request\.auth\.uid == userId;/);
  // 4: Shadow field protection
  assert.match(rulesText, /data\.keys\(\)\.hasOnly/);
  // 5-6: Identity spoofing & ID poisoning
  assert.match(rulesText, /id\.matches\('\^\[a-zA-Z0-9_\\\\-\]\+\$'\)/);
  // 7-8: Timestamp integrity & immutable fields
  assert.match(rulesText, /incoming\(\)\.createdAt == request\.time/);
  assert.match(rulesText, /incoming\(\)\.createdAt == existing\(\)\.createdAt/);
  // 9: Master gate parent check on messages
  assert.match(rulesText, /exists\(\/databases\/\$\(database\)\/documents\/users\/\$\(userId\)\/conversations\/\$\(conversationId\)\)/);
  // 10-11: Size & enum bounds
  assert.match(rulesText, /data\.text\.size\(\) <= 16000/);
  assert.match(rulesText, /data\.voiceType in \['male', 'female'\]/);
  // 12: Immutable usageLogs
  assert.match(rulesText, /match \/usageLogs\/\{logId\}[\s\S]*allow update, delete: if false;/);
});
