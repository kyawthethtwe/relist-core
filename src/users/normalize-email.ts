// Emails are stored and looked up trimmed and lowercased so 'Foo@x.com' and
// 'foo@x.com' cannot become two accounts. The database enforces the same
// form (CHK_user_email_normalized).
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
