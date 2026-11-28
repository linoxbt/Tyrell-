"use client";

import Link from "next/link";
import { ConsoleApp } from "@/components/console/ConsoleApp";
import { useRecording } from "@/lib/useView";

/** The playground's recorded run: the same console, fed from public/snapshot.json (a QIE testnet run). */
export function RecordedConsole() {
  const { view, error } = useRecording();
  return (
    <ConsoleApp
      {...(view ? { view } : {})}
      {...(error ? { error } : {})}
      notice={
        <>
          Recorded run on QIE testnet · read-only ·{" "}
          <Link href="/playground" className="text-brand hover:underline">
            back to the playground
          </Link>
        </>
      }
    />
  );
}
