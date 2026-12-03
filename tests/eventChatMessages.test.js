const test = require("node:test");
const assert = require("node:assert/strict");

test("optimistic chat messages reconcile with socket and API copies by client ID", async () => {
  const { mergeEventChatMessages } = await import("../client/src/utils/eventChatMessages.js");
  const optimistic = {
    id: "optimistic-request-1",
    clientMessageId: "request-1",
    content: "Hello",
    createdAt: "2026-12-02T18:00:00.000Z",
    author: { isMine: true },
    isOptimistic: true
  };
  const socketMessage = {
    id: "server-message-1",
    clientMessageId: "request-1",
    content: "Hello",
    createdAt: "2026-12-02T18:00:00.000Z",
    author: { faculty: "SEET" }
  };

  const afterSocket = mergeEventChatMessages([optimistic], [socketMessage]);
  const afterApiResponse = mergeEventChatMessages(afterSocket, [socketMessage]);

  assert.equal(afterApiResponse.length, 1);
  assert.equal(afterApiResponse[0].id, "server-message-1");
  assert.equal(afterApiResponse[0].author.isMine, true);
  assert.equal(afterApiResponse[0].isOptimistic, false);
});
