import { InterfaceText } from "../../../i18n/InterfaceText";

export function PortalExcelUploadLimit({ id }: { id: string }) {
  return (
    <span id={id} className="portal-excel-upload-limit">
      <InterfaceText text="Maximum 200 rows per draft or order. Price lookups process larger files in batches of 200." />
    </span>
  );
}
