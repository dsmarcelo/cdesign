/**
 * Purpose: stand-in for a user's page with alternatives (the real viewer shows live iframes): one checkout screen in four directions.
 * Props: take "original" | "summary" | "steps" | "express".
 * Light-only on purpose, like MockScreen: it represents the user's app, so it uses neutral literals rather than viewer tokens.
 */
export type StackTakeMockProps = { take: "original" | "summary" | "steps" | "express" };

const ITEMS = [["Linen shirt", "$48.00"], ["Canvas tote", "$22.00"], ["Wool socks", "$14.00"]];

const Field = ({ label, value }: { label: string; value: string }) => (
  <div className="rounded-xl border border-neutral-200 px-4 py-2.5"><p className="text-[12px] text-neutral-500">{label}</p><p className="text-[15px]">{value}</p></div>
);
const Items = () => (
  <div className="divide-y divide-neutral-100">{ITEMS.map(([name, price]) => (
    <div key={name} className="flex items-center gap-3 py-3"><span className="size-11 rounded-lg bg-neutral-200" /><span className="flex-1 text-[15px]">{name}</span><span className="text-[15px] tabular-nums">{price}</span></div>
  ))}</div>
);
const Cta = ({ children, className }: { children: string; className: string }) => (
  <div className={`grid h-[52px] place-items-center rounded-xl text-[16px] font-semibold text-white ${className}`}>{children}</div>
);

export function StackTakeMock({ take }: StackTakeMockProps) {
  return (
    <div className="flex h-full flex-col gap-4 overflow-hidden bg-white px-5 pb-5 pt-14 font-sans text-neutral-900">
      {take === "original" && <>
        <p className="text-[26px] font-bold tracking-tight">Checkout</p>
        <Field label="Name" value="Ana Souza" /><Field label="Address" value="120 Market Street" /><Field label="Card" value="Visa ending 4242" />
        <Items /><Cta className="mt-auto bg-neutral-900">Pay $84.00</Cta>
      </>}
      {take === "summary" && <>
        <div className="-mx-5 -mt-14 bg-emerald-900 px-5 pb-6 pt-14 text-white"><p className="text-[15px] text-emerald-100">Your total</p><p className="text-[44px] font-bold leading-tight tracking-tight">$84.00</p><p className="text-[14px] text-emerald-100">3 items, arrives Thursday</p></div>
        <Items /><Field label="Deliver to" value="120 Market Street" /><Field label="Pay with" value="Visa ending 4242" />
        <Cta className="mt-auto bg-emerald-800">Place order</Cta>
      </>}
      {take === "steps" && <>
        <div className="flex gap-1.5">{[1, 1, 0].map((on, i) => <span key={i} className={`h-1.5 flex-1 rounded-full ${on ? "bg-indigo-600" : "bg-neutral-200"}`} />)}</div>
        <p className="text-[26px] font-bold leading-tight tracking-tight">Where should we send it?</p>
        <Field label="Street" value="120 Market Street" /><Field label="City" value="San Francisco" /><Field label="ZIP code" value="94103" />
        <Cta className="mt-auto bg-indigo-600">Continue to payment</Cta>
      </>}
      {take === "express" && <>
        <p className="text-[26px] font-bold tracking-tight">Pay in one tap</p>
        <Cta className="bg-neutral-900">Pay with wallet</Cta>
        <Cta className="bg-orange-600">Visa ending 4242</Cta>
        <p className="text-center text-[14px] text-neutral-500">or enter your details</p>
        <Field label="Email" value="ana@example.com" /><Items />
      </>}
    </div>
  );
}

export function Preview() {
  return <div className="flex gap-6 bg-board p-6">{(["original", "summary", "steps", "express"] as const).map((t) => <div key={t} className="h-[810px] w-[402px]"><StackTakeMock take={t} /></div>)}</div>;
}
