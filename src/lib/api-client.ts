export interface SessionUser {
  id: string;
  name: string;
  email: string | null;
  role: string;
  isSuperAdmin?: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...init?.headers },
  });

  // Lire le body une seule fois en tant que texte, puis tenter le parsing JSON
  const text = await response.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    // La réponse n'est pas du JSON
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
    throw new Error(`Réponse inattendue du serveur: ${text}`);
  }

  if (!response.ok) throw new Error(body?.error || "La requête a échoué.");
  return body;
}

export const apiClient = {
  me: () => request<{ user: SessionUser | null }>("/api/auth/me"),
  superAdminSetupStatus: () =>
    request<{
      configured: boolean;
      available: boolean;
      completed: boolean;
      missingSuperAdminEmails: boolean;
      missingSetupToken: boolean;
    }>("/api/auth/super-admin/setup-status"),
  bootstrapSuperAdmin: (data: {
    fullName: string;
    email: string;
    password: string;
    setupToken: string;
  }) =>
    request<{ ok: true }>("/api/auth/super-admin/bootstrap", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  signIn: (email: string, password: string) =>
    request<{ ok: true }>("/api/auth/signin", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  signUp: (fullName: string, email: string, password: string) =>
    request<{ ok: true }>("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify({ fullName, email, password }),
    }),
  requestPasswordReset: (email: string) =>
    request<{ ok: true; message: string }>("/api/auth/password-reset/request", {
      method: "POST",
      body: JSON.stringify({ email }),
    }),
  resetPassword: (token: string, password: string) =>
    request<{ ok: true }>("/api/auth/password-reset/confirm", {
      method: "POST",
      body: JSON.stringify({ token, password }),
    }),
  signOut: () =>
    request<{ ok: true }>("/api/auth/signout", { method: "POST" }),
};