"use client";

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { User, authApi, setUnauthorizedHandler } from "../lib/api";

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const PROTECTED_PREFIXES = ["/chat", "/agent", "/admin"];
const PUBLIC_AUTH_PATHS = new Set(["/login", "/register"]);

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const isPublicAuthPage = Boolean(pathname && PUBLIC_AUTH_PATHS.has(pathname));
  const [user, setUser] = useState<User | null>(null);
  const [hasSettledProfile, setHasSettledProfile] = useState<boolean>(false);
  const [authMutationLoading, setAuthMutationLoading] = useState<boolean>(false);
  const profileCheckedRef = useRef<boolean>(false);

  const isLoading =
    authMutationLoading || (!user && !isPublicAuthPage && !hasSettledProfile);

  const refreshProfile = useCallback(async () => {
    setAuthMutationLoading(true);
    try {
      const profile = await authApi.getProfile();
      setUser(profile);
    } catch {
      setUser(null);
    } finally {
      setHasSettledProfile(true);
      setAuthMutationLoading(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      if (
        pathname &&
        PROTECTED_PREFIXES.some((prefix) => pathname.startsWith(prefix))
      ) {
        router.push("/login");
      }
    });
    return () => {
      setUnauthorizedHandler(null);
    };
  }, [pathname, router]);

  useEffect(() => {
    if (user || isPublicAuthPage || profileCheckedRef.current) {
      return;
    }

    profileCheckedRef.current = true;
    let cancelled = false;

    authApi
      .getProfile()
      .then((profile) => {
        if (!cancelled) {
          setUser(profile);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setUser(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setHasSettledProfile(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isPublicAuthPage, user]);

  const login = async (email: string, password: string) => {
    setAuthMutationLoading(true);
    try {
      const result = await authApi.login({ email, password });
      setUser(result.user);
      setHasSettledProfile(true);
    } catch (err) {
      throw err;
    } finally {
      setAuthMutationLoading(false);
    }
  };

  const register = async (
    name: string,
    email: string,
    password: string,
  ) => {
    setAuthMutationLoading(true);
    try {
      const result = await authApi.register({ name, email, password });
      setUser(result.user);
      setHasSettledProfile(true);
    } catch (err) {
      throw err;
    } finally {
      setAuthMutationLoading(false);
    }
  };

  const logout = async () => {
    try {
      await authApi.logout();
    } catch {
      // Ignore logout network errors
    } finally {
      setUser(null);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        isLoading,
        isAuthenticated: !!user,
        login,
        register,
        logout,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
