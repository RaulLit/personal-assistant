/** Shown in Telegram's command menu. Kept import-free so Node scripts can use it. */
export const BOT_COMMANDS = [
  { command: "help", description: "What I can do" },
  { command: "remind", description: "Set a reminder: /remind tomorrow 9am call mom" },
  { command: "reminders", description: "Upcoming reminders" },
  { command: "todo", description: "Add a task: /todo buy milk, or /todo shopping: eggs" },
  { command: "tasks", description: "Open tasks and lists" },
  { command: "done", description: "Complete a task: /done 3" },
  { command: "note", description: "Save a note" },
  { command: "notes", description: "Recent notes, or search: /notes wifi" },
  { command: "memory", description: "What I remember about you" },
  { command: "briefing", description: "Send today's briefing now" },
  { command: "settings", description: "City, timezone and briefing time" },
  { command: "usage", description: "Today's AI usage" },
  { command: "export", description: "Download all your data as JSON" },
  { command: "start", description: "Run setup again" },
] as const;
