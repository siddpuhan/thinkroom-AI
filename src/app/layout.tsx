import brandLogo from "../../public/thinkroom-bulb.png";
import BackendConnectionNotice from "../components/BackendConnectionNotice";
import React from 'react';
import { SupabaseProvider } from "../components/SupabaseProvider";
import { createClient } from "../lib/supabase-server";

import "./globals.css";
import "../App.css";

export const metadata = {
  title: "ThinkRoom AI",
  icons: { icon: brandLogo.src },
  description: "AI Workspace and Chat",
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const initialSession = user ? { user } : null;

  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <SupabaseProvider initialSession={initialSession}>
          <BackendConnectionNotice />
          {children}
        </SupabaseProvider>
      </body>
    </html>
  );
}
