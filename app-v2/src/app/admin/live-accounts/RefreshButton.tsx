"use client";

import { useFormStatus } from "react-dom";
import { refreshLiveAccountsAction } from "@/lib/actions/liveAccounts";
import styles from "./live-accounts.module.css";

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={styles.refresh} disabled={pending}>
      {pending ? "Refreshing… (about 10 s)" : "Refresh now"}
    </button>
  );
}

export function RefreshButton() {
  return (
    <form action={refreshLiveAccountsAction} className={styles.refreshForm}>
      <SubmitButton />
    </form>
  );
}
