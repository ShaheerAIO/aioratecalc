import { getMyApplicationAction } from "@/lib/actions/customer";
import { notFound } from "next/navigation";
import ObCallStep from "@/components/customer/ObCallStep";
import { OB_CALL_ADMIN_ONLY } from "@/lib/obCall";
import styles from "../../../customer.module.css";

// The customer books (or moves) their onboarding call. The actions enforce the
// same gate as this page: their own application, quote accepted.
export default async function CustomerObCallPage({ params }: { params: Promise<{ id: string }> }) {
  if (OB_CALL_ADMIN_ONLY) notFound();
  const { id } = await params;
  const app = await getMyApplicationAction(id);

  if (!app || !app.quoteAcceptedAt) {
    return (
      <div className={styles.centered}>
        <div className={styles.centeredInner}>
          <h1 className={styles.centeredTitle}>{app ? "Not Available Yet" : "Application Not Found"}</h1>
          <p className={styles.centeredSubtitle}>
            {app
              ? "You can book your onboarding call once your quote is signed and your billing details are in."
              : "This application doesn't exist or isn't linked to your account."}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.shell}>
      <ObCallStep applicationId={id} initial={app.obCall ?? null} />
    </div>
  );
}
