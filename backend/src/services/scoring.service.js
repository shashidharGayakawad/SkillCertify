// Pure scoring: works only on the attempt's own stored snapshots (never the live question bank or live config).
// One point per correct answer; unanswered/cleared answers are wrong; no negative marking.

const roundPercentage = (correct, total) => Math.round((correct * 10000) / total) / 100; // 2 decimals, half-up

// Per-question outcome, the single place that compares a selection with the stored answer key.
// Internal: callers must NOT forward correctOptionIndex; they may expose only these fields.
function questionOutcomes(attempt) {
  const selected = new Map((attempt.answers || []).map((a) => [String(a.questionId), a.selectedOptionIndex]));
  return attempt.questions.map((q) => {
    const choice = selected.get(String(q.questionId));
    const answered = Number.isInteger(choice);
    return {
      questionId: String(q.questionId),
      selectedOptionIndex: answered ? choice : null,
      answered,
      isCorrect: answered && choice === q.correctOptionIndex,
    };
  });
}

function scoreAttempt(attempt) {
  const outcomes = questionOutcomes(attempt);
  const totalQuestions = outcomes.length;
  const correctCount = outcomes.filter((o) => o.isCorrect).length;
  const percentage = roundPercentage(correctCount, totalQuestions);
  return {
    totalQuestions,
    correctCount,
    score: correctCount,
    percentage,
    passed: percentage >= attempt.configSnapshot.passPercentage,
  };
}

module.exports = { scoreAttempt, questionOutcomes, roundPercentage };
