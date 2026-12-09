type NamedLogoAsset = {
  label: string;
  src: string;
};

type LogoPreset = {
  match: RegExp;
  label: string;
  wordmark: string;
  assetSrc?: string;
  bgFrom: string;
  bgTo: string;
  fg: string;
  stroke?: string;
};

const LOGO_PRESETS: LogoPreset[] = [
  { match: /elring/i, label: "Elring", wordmark: "ELRING", assetSrc: "/brand-logos/elring.png", bgFrom: "#ffffff", bgTo: "#ffffff", fg: "#e30613" },
  { match: /bosch/i, label: "Bosch", wordmark: "BOSCH", assetSrc: "/brand-logos/bosch_logo.png", bgFrom: "#fff7ed", bgTo: "#ffffff", fg: "#c2410c", stroke: "#fdba74" },
  { match: /\bate\b/i, label: "ATE", wordmark: "ATE", assetSrc: "/brand-logos/ate_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /donaldson/i, label: "Donaldson", wordmark: "DONALDSON", assetSrc: "/brand-logos/donaldson_logo.png", bgFrom: "#fef2f2", bgTo: "#ffffff", fg: "#c81e1e", stroke: "#fca5a5" },
  { match: /wabco/i, label: "Wabco", wordmark: "Wabco", assetSrc: "/brand-logos/wabco_logo.png", bgFrom: "#ecfeff", bgTo: "#ffffff", fg: "#0f766e", stroke: "#67e8f9" },
  { match: /\bzf\b/i, label: "ZF", wordmark: "ZF", assetSrc: "/brand-logos/zf_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /lemforder/i, label: "Lemforder", wordmark: "LEMFORDER", assetSrc: "/brand-logos/lemforder_logo.jpg", bgFrom: "#eef2ff", bgTo: "#ffffff", fg: "#4338ca", stroke: "#a5b4fc" },
  { match: /sachs/i, label: "Sachs", wordmark: "SACHS", assetSrc: "/brand-logos/sachs_logo.png", bgFrom: "#f5f3ff", bgTo: "#ffffff", fg: "#6d28d9", stroke: "#c4b5fd" },
  { match: /boge/i, label: "Boge", wordmark: "BOGE", assetSrc: "/brand-logos/boge_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#0f172a", stroke: "#cbd5e1" },
  { match: /mann/i, label: "MANN", wordmark: "MANN", assetSrc: "/brand-logos/mann_logo.png", bgFrom: "#fefce8", bgTo: "#ffffff", fg: "#a16207", stroke: "#fde047" },
  { match: /\bgates\b/i, label: "Gates", wordmark: "GATES", assetSrc: "/brand-logos/gates_logo.jpeg", bgFrom: "#ffffff", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /febi/i, label: "febi", wordmark: "FEBI", assetSrc: "/brand-logos/febi_logo.png", bgFrom: "#fef2f2", bgTo: "#ffffff", fg: "#b91c1c", stroke: "#fca5a5" },
  { match: /corteco/i, label: "Corteco", wordmark: "CORTECO", assetSrc: "/brand-logos/corteco_logo.jpg", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#1f2937", stroke: "#cbd5e1" },
  { match: /(?:euroricambi|euricambi)/i, label: "Euroricambi", wordmark: "EURORICAMBI", assetSrc: "/brand-logos/euroricambi_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#1f2937", stroke: "#cbd5e1" },
  { match: /\bfte\b/i, label: "FTE", wordmark: "FTE", assetSrc: "/brand-logos/fte_logo.png", bgFrom: "#eef2ff", bgTo: "#ffffff", fg: "#1e3a8a", stroke: "#93c5fd" },
  { match: /\bswf\b/i, label: "SWF", wordmark: "SWF", assetSrc: "/brand-logos/swf_logo.jpg", bgFrom: "#fff7ed", bgTo: "#ffffff", fg: "#c2410c", stroke: "#fdba74" },
  { match: /\bbf\b/i, label: "BF", wordmark: "BF", assetSrc: "/brand-logos/bf_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#00569d", stroke: "#7db7e8" },
  { match: /blue\s*print|blueprint/i, label: "Blue Print", wordmark: "BLUE PRINT", assetSrc: "/brand-logos/blueprint_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /\bswag\b/i, label: "SWAG", wordmark: "SWAG", assetSrc: "/brand-logos/swag_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /beral/i, label: "Beral", wordmark: "BERAL", assetSrc: "/brand-logos/beral_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /borg\s*warner/i, label: "BorgWarner", wordmark: "BORGWARNER", assetSrc: "/brand-logos/borgwarner_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /continental|contitech/i, label: "Continental", wordmark: "CONTINENTAL", assetSrc: "/brand-logos/continental_logo.png", bgFrom: "#fefce8", bgTo: "#ffffff", fg: "#a16207", stroke: "#fde047" },
  { match: /dayco/i, label: "Dayco", wordmark: "DAYCO", assetSrc: "/brand-logos/dayco_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /galfer/i, label: "Galfer", wordmark: "GALFER", assetSrc: "/brand-logos/galfer_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /garrett/i, label: "Garrett", wordmark: "GARRETT", assetSrc: "/brand-logos/garrett_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /hengst/i, label: "Hengst", wordmark: "HENGST", assetSrc: "/brand-logos/hengst.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /holset/i, label: "Holset", wordmark: "HOLSET", assetSrc: "/brand-logos/holset_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /\bihi\b/i, label: "IHI", wordmark: "IHI", assetSrc: "/brand-logos/IHI_Logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /matador/i, label: "Matador", wordmark: "MATADOR", assetSrc: "/brand-logos/matador_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /monroe/i, label: "Monroe", wordmark: "MONROE", assetSrc: "/brand-logos/monroe_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /moog/i, label: "Moog", wordmark: "MOOG", assetSrc: "/brand-logos/moog_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /phoenix/i, label: "Phoenix", wordmark: "PHOENIX", assetSrc: "/brand-logos/phoenix_logo.svg", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /purolator/i, label: "Purolator", wordmark: "PUROLATOR", assetSrc: "/brand-logos/purolator_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /schwitzer/i, label: "Schwitzer", wordmark: "SCHWITZER", assetSrc: "/brand-logos/schwitzer_logo.jpeg", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /uniroyal/i, label: "Uniroyal", wordmark: "UNIROYAL", assetSrc: "/brand-logos/uniroyal_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /pierburg/i, label: "Pierburg", wordmark: "PIERBURG", bgFrom: "#eef6ff", bgTo: "#ffffff", fg: "#00569d", stroke: "#7db7e8" },
  { match: /\btrw\b/i, label: "TRW", wordmark: "TRW", assetSrc: "/brand-logos/trw_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1e40af", stroke: "#93c5fd" },
  { match: /hella/i, label: "Hella", wordmark: "HELLA", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#bfdbfe" },
  { match: /hepu/i, label: "HEPU", wordmark: "HEPU", assetSrc: "/brand-logos/hepu_logo.png", bgFrom: "#f0fdf4", bgTo: "#ffffff", fg: "#15803d", stroke: "#86efac" },
  { match: /valeo/i, label: "Valeo", wordmark: "VALEO", assetSrc: "/brand-logos/valeo_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /skf/i, label: "SKF", wordmark: "SKF", assetSrc: "/brand-logos/skf_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /nrf/i, label: "NRF", wordmark: "NRF", assetSrc: "/brand-logos/nrf_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /nissens/i, label: "Nissens", wordmark: "NISSENS", assetSrc: "/brand-logos/nissens_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /master\s*power/i, label: "Master Power", wordmark: "MASTER POWER", assetSrc: "/brand-logos/masterpower_logo.png", bgFrom: "#fff7ed", bgTo: "#ffffff", fg: "#c2410c", stroke: "#fdba74" },
  { match: /meyle/i, label: "Meyle", wordmark: "MEYLE", assetSrc: "/brand-logos/meyle_logo.svg", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /mahle/i, label: "Mahle", wordmark: "MAHLE", assetSrc: "/brand-logos/mahle_logo.jpg", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /kolbenschmidt|kolben\s*schmidt|(^|\s)ks(\s|$)/i, label: "Kolbenschmidt", wordmark: "KS", assetSrc: "/brand-logos/kolbenschmidt_logo.jpeg", bgFrom: "#eef6ff", bgTo: "#ffffff", fg: "#005aa9", stroke: "#7db7e8" },
  { match: /behr/i, label: "Behr", wordmark: "BEHR", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /payen/i, label: "Payen", wordmark: "PAYEN", assetSrc: "/brand-logos/payen_logo.jpg", bgFrom: "#fff7ed", bgTo: "#ffffff", fg: "#111827", stroke: "#fdba74" },
  { match: /jurid/i, label: "Jurid", wordmark: "JURID", assetSrc: "/brand-logos/jurid_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /goetze/i, label: "Goetze", wordmark: "GOETZE", assetSrc: "/brand-logos/goetze_logo.png", bgFrom: "#fefce8", bgTo: "#ffffff", fg: "#111827", stroke: "#fde047" },
  { match: /glyco/i, label: "Glyco", wordmark: "GLYCO", assetSrc: "/brand-logos/glyco_logo.jpg", bgFrom: "#fef2f2", bgTo: "#ffffff", fg: "#b91c1c", stroke: "#fca5a5" },
  { match: /nural/i, label: "Nural", wordmark: "NURAL", assetSrc: "/brand-logos/nural_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /ferodo/i, label: "Ferodo", wordmark: "FERODO", assetSrc: "/brand-logos/ferodo_logo.png", bgFrom: "#fef2f2", bgTo: "#ffffff", fg: "#111827", stroke: "#fca5a5" },
  { match: /champion/i, label: "Champion", wordmark: "CHAMPION", assetSrc: "/brand-logos/champion_logo.png", bgFrom: "#fff7ed", bgTo: "#ffffff", fg: "#111827", stroke: "#fdba74" },
  { match: /beru/i, label: "Beru", wordmark: "BERU", assetSrc: "/brand-logos/beru_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /(^|\\s)ae(\\s|$)|ae parts/i, label: "AE", wordmark: "AE", assetSrc: "/brand-logos/ae_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /fp\\s*diesel|fp-diesel/i, label: "FP Diesel", wordmark: "FP DIESEL", assetSrc: "/brand-logos/fpdiesel_logo.png", bgFrom: "#fef2f2", bgTo: "#ffffff", fg: "#111827", stroke: "#fca5a5" },
  { match: /titanx/i, label: "TITANX", wordmark: "TITANX", assetSrc: "/brand-logos/titanx_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#00569d", stroke: "#7db7e8" },
  { match: /^(?:victor\s+)?reinz$/i, label: "Victor Reinz", wordmark: "VICTOR REINZ", assetSrc: "/brand-logos/victor_reinz_logo.jpeg", bgFrom: "#ffffff", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /luk/i, label: "LuK", wordmark: "LUK", assetSrc: "/brand-logos/luk_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#0f172a", stroke: "#cbd5e1" },
  { match: /ina/i, label: "INA", wordmark: "INA", assetSrc: "/brand-logos/ina_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#0f172a", stroke: "#cbd5e1" },
  { match: /fag/i, label: "FAG", wordmark: "FAG", assetSrc: "/brand-logos/fag_logo.jpg", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#0f172a", stroke: "#cbd5e1" },
  { match: /knorr/i, label: "Knorr", wordmark: "KNORR", assetSrc: "/brand-logos/knorr_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#0f172a", stroke: "#cbd5e1" },
  { match: /brembo/i, label: "Brembo", wordmark: "BREMBO", assetSrc: "/brand-logos/brembo_logo.svg", bgFrom: "#fef2f2", bgTo: "#ffffff", fg: "#b91c1c", stroke: "#fca5a5" },
  { match: /mercedes|benz/i, label: "Mercedes-Benz", wordmark: "MB", assetSrc: "/brand-logos/mercedes-benz-star.svg", bgFrom: "#f3f4f6", bgTo: "#ffffff", fg: "#111827", stroke: "#cbd5e1" },
  { match: /\bman\b/i, label: "MAN", wordmark: "MAN", assetSrc: "/brand-logos/man_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /volvo/i, label: "Volvo", wordmark: "VOLVO", assetSrc: "/brand-logos/volvo_logo.png", bgFrom: "#ecfeff", bgTo: "#ffffff", fg: "#0f766e", stroke: "#99f6e4" },
  { match: /\bdaf\b/i, label: "DAF", wordmark: "DAF", assetSrc: "/brand-logos/daf_logo.png", bgFrom: "#fff7ed", bgTo: "#ffffff", fg: "#c2410c", stroke: "#fdba74" },
  { match: /scania/i, label: "Scania", wordmark: "SCANIA", assetSrc: "/brand-logos/scania_logo.jpeg", bgFrom: "#f0fdf4", bgTo: "#ffffff", fg: "#166534", stroke: "#86efac" },
  { match: /volkswagen|(^|\s)vw(\s|$)/i, label: "Volkswagen", wordmark: "VW", assetSrc: "/brand-logos/volkswagen_logo.png", bgFrom: "#eef2ff", bgTo: "#ffffff", fg: "#4338ca", stroke: "#a5b4fc" },
  { match: /\baudi\b/i, label: "Audi", wordmark: "AUDI", assetSrc: "/brand-logos/audi_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#0f172a", stroke: "#cbd5e1" },
  { match: /\bbmw\b/i, label: "BMW", wordmark: "BMW", assetSrc: "/brand-logos/bmw_logo.jpeg", bgFrom: "#eef2ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /\bford\b/i, label: "Ford", wordmark: "FORD", assetSrc: "/brand-logos/ford_logo.png", bgFrom: "#eff6ff", bgTo: "#ffffff", fg: "#1d4ed8", stroke: "#93c5fd" },
  { match: /\bnissan\b/i, label: "Nissan", wordmark: "NISSAN", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /renault/i, label: "Renault", wordmark: "RENAULT", assetSrc: "/brand-logos/renault_logo.png", bgFrom: "#fefce8", bgTo: "#ffffff", fg: "#a16207", stroke: "#fde047" },
  { match: /\biveco\b/i, label: "Iveco", wordmark: "IVECO", assetSrc: "/brand-logos/iveco_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /toyota/i, label: "Toyota", wordmark: "TOYOTA", assetSrc: "/brand-logos/toyota_logo.jpeg", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /citroen/i, label: "Citroen", wordmark: "CITROEN", assetSrc: "/brand-logos/citroen_logo.jpeg", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /\bfiat\b/i, label: "Fiat", wordmark: "FIAT", assetSrc: "/brand-logos/fiat_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /\bseat\b/i, label: "Seat", wordmark: "SEAT", assetSrc: "/brand-logos/seat_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /skoda|škoda/i, label: "Skoda", wordmark: "SKODA", assetSrc: "/brand-logos/skoda_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /hyundai/i, label: "Hyundai", wordmark: "HYUNDAI", assetSrc: "/brand-logos/hyundai_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /\bkia\b/i, label: "Kia", wordmark: "KIA", assetSrc: "/brand-logos/kia_logo.jpeg", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /porsche/i, label: "Porsche", wordmark: "PORSCHE", assetSrc: "/brand-logos/porsche_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /cummins/i, label: "Cummins", wordmark: "CUMMINS", assetSrc: "/brand-logos/cummins_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /irisbus/i, label: "Irisbus", wordmark: "IRISBUS", assetSrc: "/brand-logos/irisbus_logo.jpeg", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
  { match: /neoplan/i, label: "Neoplan", wordmark: "NEOPLAN", assetSrc: "/brand-logos/neoplan_logo.png", bgFrom: "#f8fafc", bgTo: "#ffffff", fg: "#334155", stroke: "#cbd5e1" },
];

function encodeSvg(svg: string) {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function buildSvgPreset(preset: LogoPreset) {
  const fontSize = preset.wordmark.length > 8 ? "16" : preset.wordmark.length > 5 ? "22" : "28";
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" role="img" aria-label="${preset.label}">
      <defs>
        <linearGradient id="g" x1="0" x2="1" y1="0" y2="1">
          <stop offset="0%" stop-color="${preset.bgFrom}" />
          <stop offset="100%" stop-color="${preset.bgTo}" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="112" height="112" rx="26" fill="url(#g)" stroke="${preset.stroke || "#dbe3f0"}" stroke-width="4"/>
      <rect x="16" y="16" width="88" height="88" rx="20" fill="rgba(255,255,255,0.82)" />
      <text x="60" y="67" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${fontSize}" font-weight="800" letter-spacing="1.5" fill="${preset.fg}">
        ${preset.wordmark}
      </text>
    </svg>
  `;
  return encodeSvg(svg);
}

function findPreset(value: string) {
  const text = String(value || "").trim();
  if (!text) return null;
  return LOGO_PRESETS.find((preset) => preset.match.test(text)) || null;
}

export function resolveNamedLogo(value: string | null | undefined): NamedLogoAsset | null {
  const preset = findPreset(String(value || ""));
  if (!preset) return null;
  return {
    label: preset.label,
    src: preset.assetSrc || buildSvgPreset(preset),
  };
}

// Vehicle compatibility must never match the parts-supplier presets by substring
// (for example WIESMANN -> MANN or ALPINA -> INA).
const VEHICLE_LOGO_NAMES: Record<string, string> = {
  mercedes: "Mercedes-Benz", mercedesbenz: "Mercedes-Benz", benz: "Mercedes-Benz",
  man: "MAN", volvo: "Volvo", daf: "DAF", scania: "Scania",
  volkswagen: "Volkswagen", vw: "Volkswagen", audi: "Audi", bmw: "BMW",
  ford: "Ford", fordusa: "Ford", nissan: "Nissan", renault: "Renault", renaulttrucks: "Renault",
  iveco: "Iveco", toyota: "Toyota", citroen: "Citroen", fiat: "Fiat",
  seat: "Seat", skoda: "Skoda", hyundai: "Hyundai", kia: "Kia",
  porsche: "Porsche", cummins: "Cummins", irisbus: "Irisbus", neoplan: "Neoplan",
};

export function resolveVehicleLogo(value: string | null | undefined): NamedLogoAsset | null {
  const key = String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const label = VEHICLE_LOGO_NAMES[key];
  if (!label) return null;
  const preset = LOGO_PRESETS.find((entry) => entry.label === label);
  return preset ? { label: preset.label, src: preset.assetSrc || buildSvgPreset(preset) } : null;
}
