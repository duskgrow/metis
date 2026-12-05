const answerMarker = "METIS_TEST_USER_QUESTION_ANSWER";
const cancelMarker = "METIS_TEST_USER_QUESTION_CANCEL";

export const inject = ["tools", "userQuestions"];

export function apply(ctx) {
  console.log("[metis-test] user-question fixture loaded");
  const reportTool = () => {
    const tool = ctx.tools.get("ask_user_question");
    const params = tool && typeof tool === "object" ? tool.parameters : undefined;
    const props =
      params && typeof params === "object" && "properties" in params && typeof params.properties === "object"
        ? params.properties
        : params;
    const hasQuestions = Boolean(props && typeof props === "object" && "questions" in props);
    const hasTimeout = Boolean(props && typeof props === "object" && "timeout" in props);
    console.log(
      `[metis-test] ask_user_question registered=${tool !== undefined} legacy=${hasQuestions && !hasTimeout}`,
    );
  };
  ctx.on("ready", reportTool);
  reportTool();

  ctx.on(
    "agent/created",
    ({ agent }) => {
      reportTool();
      agent.ctx.on("session/event", (_session, event) => {
        if (
          event.type !== "user/message"
          || !Array.isArray(event.data.content)
        ) {
          return;
        }
        const text = event.data.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");

        if (text.includes(answerMarker)) {
          console.log("[metis-test] user_question answer requested");
          return Promise.resolve()
            .then(() =>
              ctx.userQuestions.ask({
                agent,
                questions: [
                  {
                    id: "q-mode",
                    header: "Deploy",
                    question: "Choose a target environment",
                    options: [
                      {
                        label: "Staging",
                        description: "Deploy to staging first",
                      },
                      {
                        label: "Production",
                        description: "Deploy directly",
                      },
                    ],
                    multiSelect: false,
                  },
                  {
                    id: "q-checks",
                    header: "Checks",
                    question: "Which checks should run?",
                    options: [{ label: "Unit" }, { label: "Lint" }],
                    multiSelect: true,
                  },
                ],
              })
            )
            .then((result) => {
              console.log(
                `[metis-test] user_question answered ${JSON.stringify(result)}`,
              );
              agent.cancel({ kind: "user" });
            })
            .catch((error) => {
              console.log(
                `[metis-test] user_question failed ${error?.name ?? "Error"}:${error?.code ?? ""}:${
                  error?.message ?? String(error)
                }`,
              );
              agent.cancel({ kind: "user" });
            });
        }

        if (text.includes(cancelMarker)) {
          console.log("[metis-test] user_question cancel requested");
          return Promise.resolve()
            .then(() =>
              ctx.userQuestions.ask({
                agent,
                questions: [
                  {
                    id: "q-plan",
                    header: "Plan Review",
                    question: "Approve this plan?",
                    detail: "## Plan\n\n1. Update client\n2. Run tests",
                    options: [
                      {
                        label: "Approve plan",
                        description: "Proceed with implementation",
                      },
                      {
                        label: "Revise",
                        description: "Keep planning",
                      },
                    ],
                    intent: {
                      kind: "plan-review",
                      approve: "Approve plan",
                      callId: "call-plan-1",
                    },
                  },
                ],
              })
            )
            .then((result) => {
              console.log(
                `[metis-test] user_question answered ${JSON.stringify(result)}`,
              );
              agent.cancel({ kind: "user" });
            })
            .catch((error) => {
              console.log(
                `[metis-test] user_question rejected ${error?.name ?? "Error"}:${error?.code ?? ""}:${
                  error?.message ?? String(error)
                }`,
              );
              agent.cancel({ kind: "user" });
            });
        }
      });
    },
    { global: true },
  );
}
