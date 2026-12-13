import { createContext, useContext, useMemo, useState, type ReactNode } from "react";

const API_BASE = import.meta.env.VITE_API_BASE || '';

type AuthUser = {
  id: string;
  email: string;
  username: string;
  name: string;
};

type AuthContextValue = {
  user: AuthUser | null;
  isAuthenticated: boolean;
  login: (emailOrUsername: string, password: string) => Promise<void>;
  register: (name: string, email: string, username: string, password: string) => Promise<void>;
  logout: () => void;
};

const AuthContext = createContext<AuthContextValue | null>(null);

const LS_KEY_TOKEN = "constrack_token";
const LS_KEY_USER = "constrack_user";

// Helper function to check if token is expired
function isTokenExpired(token: string): boolean {
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    const currentTime = Date.now() / 1000;
    return payload.exp < currentTime;
  } catch {
    return true; // If we can't parse, assume expired
  }
}

/**
 * Read the saved sign-in from localStorage, clearing it if it is expired or unreadable.
 */
function loadStoredUser(): AuthUser | null {
  const token = localStorage.getItem(LS_KEY_TOKEN);
  const userStr = localStorage.getItem(LS_KEY_USER);
  if (!token || !userStr) return null;

  try {
    if (!isTokenExpired(token)) return JSON.parse(userStr) as AuthUser;
  } catch {
    // Unreadable user data: fall through and clear it
  }
  localStorage.removeItem(LS_KEY_TOKEN);
  localStorage.removeItem(LS_KEY_USER);
  return null;
}

/**
 * Context provider for managing user authentication state.
 * Handles login, registration, logout, and token persistence in localStorage.
 * The saved user is restored before the first render, so RequireAuth does not
 * redirect a signed-in user to /login when the page is reloaded.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(loadStoredUser);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isAuthenticated: !!user,
      login: async (emailOrUsername: string, password: string) => {
        const res = await fetch(`${API_BASE}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: emailOrUsername, password }),
        });
        if (!res.ok) {
          const err = await res.json();
          throw new Error(err.error || "Login failed");
        }
        const data = await res.json();
        localStorage.setItem(LS_KEY_TOKEN, data.token);
        localStorage.setItem(LS_KEY_USER, JSON.stringify(data.user));
        setUser(data.user);
      },
      register: async (name: string, email: string, username: string, password: string) => {
        const res = await fetch(`${API_BASE}/api/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, email, username, password }),
        });
        if (!res.ok) {
          const err = await res.json();
          throw new Error(err.error || "Register failed");
        }
        const data = await res.json();
        localStorage.setItem(LS_KEY_TOKEN, data.token);
        localStorage.setItem(LS_KEY_USER, JSON.stringify(data.user));
        setUser(data.user);
      },
      logout: () => {
        setUser(null);
        localStorage.removeItem(LS_KEY_TOKEN);
        localStorage.removeItem(LS_KEY_USER);
      },
    }),
    [user]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
