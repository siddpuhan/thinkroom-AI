"use client";

import React, { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useSupabase } from "../components/SupabaseProvider";
import Image from "next/image";
import signInArt from "../../public/sign-in-art.jpg";
import brandLogo from "../../public/thinkroom-bulb.png";
import "./sign-in.css";
import ProductionLandingPage from "../components/landing/ProductionLandingPage";

export default function Home() {
  const router = useRouter();
  const { session, supabase } = useSupabase();

  useEffect(() => {
    if (session) router.replace("/chat");
  }, [session, router]);

  const [emailMode, setEmailMode] = useState<"login" | "signup" | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");

  const googleAuth = async () => {
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: `${window.location.origin}/auth/callback`,
      },
    });

    if (error) {
      setError(error.message);
      return;
    }

    if (data?.url) {
      window.location.assign(data.url);
    }
  };

  const emailAuth = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError("");

    try {
      if (emailMode === "signup") {
        const { error } = await supabase.auth.signUp({
          email,
          password,
        });

        if (error) {
          setError(error.message);
          return;
        }
      } else {
        const { error } = await supabase.auth.signInWithPassword({
          email,
          password,
        });

        if (error) {
          setError(error.message);
          return;
        }
      }

      router.replace("/chat");
    } catch (err: any) {
      console.error(err);
      setError(err?.message || "Authentication failed");
    }
  };

  if (emailMode) {
    return (
      <main className="tr-auth">
        <section className="tr-auth-card" aria-labelledby="auth-heading">
          <div className="tr-auth-art">
            <Image src={signInArt} alt="" fill priority sizes="(max-width: 720px) 100vw, 50vw" />
            <div className="tr-auth-art-copy"><span>THINKROOM</span><h2>Good ideas.<br />Shared minds.</h2><p>A place for the conversation.<br />And everything that comes next.</p></div>
          </div>
          <div className="tr-auth-form-panel">
            <button type="button" className="tr-auth-back" onClick={() => { setError(""); setEmailMode(null); }}>← Back to ThinkRoom</button>
            <div className="tr-auth-form-content">
              <div className="tr-auth-brand"><Image src={brandLogo} alt="" width={30} height={36} /><span>ThinkRoom</span></div>
              <h1 id="auth-heading">{emailMode === "login" ? "Back in the loop." : "Make room for ideas."}</h1>
              <p className="tr-auth-subtitle">{emailMode === "login" ? "Sign in to continue the conversation." : "Create an account to start collaborating."}</p>
              <button type="button" className="tr-auth-google" onClick={googleAuth}><span aria-hidden="true">G</span>Continue with Google<span aria-hidden="true">↗</span></button>
              <div className="tr-auth-divider"><span>or use your email</span></div>
              <form onSubmit={emailAuth}>
                <label htmlFor="auth-email">Email address</label>
                <input id="auth-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" required />
                <label htmlFor="auth-password">Password</label>
                <input id="auth-password" type="password" autoComplete={emailMode === "signup" ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter your password" required minLength={6} />
                {error && <p className="tr-auth-error" role="alert">{error}</p>}
                <button type="submit" className="tr-auth-submit">{emailMode === "login" ? "Sign in" : "Create account"}<span aria-hidden="true">→</span></button>
              </form>
              <p className="tr-auth-switch">{emailMode === "login" ? "New to ThinkRoom?" : "Already have an account?"} <button type="button" onClick={() => setEmailMode(emailMode === "login" ? "signup" : "login")}>{emailMode === "login" ? "Create an account" : "Sign in"}</button></p>
            </div>
          </div>
        </section>
      </main>
    );
  }

  return (
    <ProductionLandingPage
      onEnterChat={() => setEmailMode("login")}
      onEnterResources={() => setEmailMode("signup")}
    />
  );
}