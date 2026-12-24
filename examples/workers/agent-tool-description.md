Launch an autonomous worker for independent implementation, exploration or research when parallel work or a separate context helps. Use direct tools for known, routine tasks.

## Usage notes
- Give a short description and a self-contained prompt with the objective, evidence, decisions, file ownership, authorization boundaries, acceptance criteria and checks already run.
- Workers inherit system rules. Use instructions to supplement them. Set inherit_context to include conversation history. Model and thinking default to the parent's. Choose tools, extensions and skills at launch; these limits are not a sandbox.
- Launch independent workers in one message. Give editors disjoint files. Do not duplicate delegated work.
- In the TUI, launches and resumes always run in the background. Continue other work or end your turn; completion notifies you. Do not poll or sleep. Outside the TUI, run_in_background: false requests inline output.
- Only the main agent controls workers. Use the returned ID, not the description: steer_subagent redirects running work, stop_subagent requests cancellation, and get_subagent_result retrieves results.
- Use resume only after execution ends. It keeps the conversation and configuration. Supply prompt and optionally description, run_in_background and max_turns. Start a new worker to change configuration.
- Inspect actual changes and verify results before reporting success. Summarize findings for the user; worker output is not shown directly.{{isolationGuideline}}
