import Link from "next/link";

export default function Page() {
  return <section className="mx-auto max-w-2xl p-8"><h1 className="font-display text-3xl">Guidance and web research</h1><p className="mt-4">Advice uses reviewed guidance skills and cited web research, plus your approved life context and memories if you have added them. A private documents library is not part of this interface.</p><Link className="mt-4 inline-block underline" href="/context">Build your life context</Link></section>;
}
