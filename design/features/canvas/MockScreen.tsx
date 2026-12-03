/**
 * Purpose: stand-in content for a user's page inside a frame (the real viewer shows a live iframe).
 * Props: kind "list" | "form" | "sheet" | "done"; picked (draw the element-selection overlay on the primary button).
 * Light-only on purpose: it represents the user's app, not viewer chrome, so it uses neutral literals rather than viewer tokens.
 */
export type MockScreenProps = { kind: "list" | "form" | "sheet" | "done"; picked?: boolean };

const Row = ({ w }: { w: string }) => (
  <div className="flex items-center gap-3 border-b border-neutral-100 py-3"><div className="size-9 rounded-full bg-neutral-200" />
    <div className="flex-1 space-y-1.5"><div className={`h-2.5 rounded bg-neutral-300 ${w}`} /><div className="h-2 w-1/3 rounded bg-neutral-200" /></div>
    <div className="h-2.5 w-12 rounded bg-neutral-300" /></div>
);

export function MockScreen({ kind, picked }: MockScreenProps) {
  return (
    <div className="relative flex h-full flex-col bg-white font-sans text-neutral-900">
      <div className="flex h-12 items-center justify-between px-5 text-[13px] font-semibold"><span>9:41</span><span className="h-2.5 w-14 rounded bg-neutral-900/80" /></div>
      {kind === "done" ? (
        <div className="m-auto px-8 text-center"><div className="mx-auto grid size-16 place-items-center rounded-full bg-emerald-100 text-2xl text-emerald-600">✓</div>
          <p className="mt-4 text-[20px] font-semibold">Venda registrada</p><p className="mt-1 text-[14px] text-neutral-500">R$ 1.284,00 · 3 itens</p></div>
      ) : (
        <div className="flex-1 px-5">
          <p className="text-[26px] font-bold tracking-tight">{kind === "list" ? "Vendas" : "Nova venda"}</p>
          <div className="mt-3 flex gap-2">{["Hoje", "Semana", "Mês"].map((c, i) => <span key={c} className={`rounded-full px-3 py-1 text-[12px] ${i ? "bg-neutral-100" : "bg-neutral-900 text-white"}`}>{c}</span>)}</div>
          <div className="mt-3">{["w-2/3", "w-1/2", "w-3/4", "w-2/5", "w-3/5", "w-1/2"].map((w, i) => <Row key={i} w={w} />)}</div>
        </div>
      )}
      {kind !== "done" && (
        <div className="relative m-5 mt-auto">
          <div className="grid h-12 place-items-center rounded-xl bg-neutral-900 text-[15px] font-semibold text-white">{kind === "list" ? "Nova venda" : "Continuar"}</div>
          {picked && <><div className="pointer-events-none absolute -inset-px bg-pick/5 outline-2 outline-pick" />
            <span className="absolute left-0 top-full mt-1 rounded-[3px] bg-pick px-1.5 text-[11px] font-medium leading-5 text-white">button · 350×48</span></>}
        </div>
      )}
      {kind === "sheet" && (
        <div className="absolute inset-0 flex flex-col justify-end bg-black/40">
          <div className="rounded-t-2xl bg-white p-5 pb-8"><div className="mx-auto mb-4 h-1 w-10 rounded-full bg-neutral-300" />
            <p className="text-[18px] font-semibold">Para quem é a venda?</p>
            <div className="mt-3 h-10 rounded-lg bg-neutral-100" />{["w-1/2", "w-2/3", "w-2/5"].map((w, i) => <Row key={i} w={w} />)}</div>
        </div>
      )}
    </div>
  );
}

export function Preview() {
  return <div className="flex gap-6 bg-board p-6">{(["list", "form", "sheet", "done"] as const).map((k) => <div key={k} className="h-[874px] w-[402px]"><MockScreen kind={k} picked={k === "list"} /></div>)}</div>;
}
