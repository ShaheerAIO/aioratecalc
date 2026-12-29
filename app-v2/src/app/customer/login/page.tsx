import styles from "@/styles/auth.module.css";

// Where every signed-out /customer request lands. There is deliberately no way
// to sign in or ask for a link here (2026-12-29, product owner): merchants go
// back to the link in their email.
export default function CustomerLoginPage() {
  return (
    <div className={styles.page}>
      <div className={styles.card}>
        <h1 className={styles.title}>Use Your AIO Link</h1>
        <p className={styles.subtitle}>
          To continue, open the link in your email from AIO. If you can&apos;t find it, or it brings
          you back here, contact your AIO representative.
        </p>
      </div>
    </div>
  );
}
