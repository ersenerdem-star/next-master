import { useEffect, useState } from "react";
import { supabaseClient } from "../../infrastructure/api/supabaseClient";
import { SectionCard } from "../../presentation/components/common/SectionCard";

type DailySupplierNotice = {
  supplier_name: string;
  source_day: string;
  brands: string[];
  candidate_count: number;
};

export function DailySupplierNotices({ locale }: { locale: string }) {
  const [notices, setNotices] = useState<DailySupplierNotice[]>([]);
  const tr = locale === "tr";

  useEffect(() => {
    const controller = new AbortController();
    const refresh = async () => {
      const { data, error } = await supabaseClient.rpc("list_supplier_daily_source_notices").abortSignal(controller.signal);
      if (!error && !controller.signal.aborted) setNotices((data ?? []) as DailySupplierNotice[]);
    };
    const handleFocus = () => void refresh();
    handleFocus();
    window.addEventListener("focus", handleFocus);
    return () => {
      controller.abort();
      window.removeEventListener("focus", handleFocus);
    };
  }, []);

  if (!notices.length) return null;
  const latest = notices.filter((notice, index) =>
    notices.findIndex((entry) => entry.supplier_name === notice.supplier_name) === index);

  return (
    <SectionCard title={tr ? "Tedarikçi fiyat güncellemeleri" : "Supplier price updates"}>
      <ul aria-live="polite">
        {latest.map((notice) => (
          <li key={notice.supplier_name}>
            <strong>{tr ? `${notice.supplier_name} fiyat güncellemesi geldi` : `${notice.supplier_name} sent a price update`}</strong>
            {" · "}
            <time dateTime={notice.source_day}>{new Intl.DateTimeFormat(tr ? "tr-TR" : "en-GB", {
              dateStyle: "medium", timeZone: "UTC",
            }).format(new Date(notice.source_day + "T00:00:00Z"))}</time>
            <p>{notice.brands.join(", ")} · {tr
              ? `${notice.candidate_count} liste inceleme için yüklendi.`
              : `${notice.candidate_count} lists uploaded for review.`}</p>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}
