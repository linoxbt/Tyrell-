import type { Metadata } from "next";
import { RecordedConsole } from "@/components/playground/RecordedConsole";

export const metadata: Metadata = {
  title: "Recorded run · Playground · Tyrell",
  description: "The Tyrell console with real data from a run on QIE mainnet: a poisoned token, the AI judge, a quarantine, its blast radius and every payment decision. Read-only, no wallet needed.",
};

export default function Page() {
  return <RecordedConsole />;
}
