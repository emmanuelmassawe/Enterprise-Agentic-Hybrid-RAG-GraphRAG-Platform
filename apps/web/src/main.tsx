import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ClerkProvider } from "@clerk/react";
import { App } from "./App";
import { smokeConfig } from "./config";
import "./style.css";

const config = smokeConfig(import.meta.env);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {config ? (
      <ClerkProvider publishableKey={config.publishableKey}>
        <App />
      </ClerkProvider>
    ) : (
      <main>
        <span className="badge">STAGING SETUP REQUIRED</span>
        <h1>Platform connection checks</h1>
        <p>
          Set VITE_API_BASE_URL to the staging gateway origin and
          VITE_CLERK_PUBLISHABLE_KEY to the matching Clerk dev application
          public key, then rebuild.
        </p>
        <p>
          This page only supports the reviewed staging destinations. No login or
          API requests have been started by the app. Never use backend secrets
          in VITE variables.
        </p>
      </main>
    )}
  </StrictMode>,
);
