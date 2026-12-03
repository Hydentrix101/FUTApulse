const test = require("node:test");
const assert = require("node:assert/strict");

test("registration forms prefill matching profile fields while respecting answer types", async () => {
  const { getInitialRegistrationAnswers } = await import("../client/src/utils/registrationAnswers.js");
  const answers = getInitialRegistrationAnswers([
    { id: "department", question: "Your DEPARTMENT", answerType: "text" },
    { id: "level", question: "Current level", answerType: "options", options: ["100L", "300L"] },
    { id: "faculty", question: "Faculty", answerType: "text" },
    { id: "other", question: "What brought you here?", answerType: "text" }
  ], {
    department: "Computer Science",
    level: "300",
    faculty: "SEET"
  });

  assert.deepEqual(answers, {
    department: "Computer Science",
    level: "300L",
    faculty: "SEET",
    other: ""
  });
});

test("numeric level questions receive a number and unmatched dropdown values stay blank", async () => {
  const { getInitialRegistrationAnswers } = await import("../client/src/utils/registrationAnswers.js");
  const answers = getInitialRegistrationAnswers([
    { id: "level", question: "Level", answerType: "number" },
    { id: "faculty", question: "Faculty", answerType: "options", options: ["SEET", "SAAT"] }
  ], { level: "400L", faculty: "SOC" });

  assert.deepEqual(answers, { level: "400", faculty: "" });
});
