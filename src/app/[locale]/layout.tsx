import "../globals.css";
import type { Metadata, Viewport } from "next";
import { Footer } from "@/components/footer";
import { Header } from "@/components/header";
import { MotionRoot } from "@/components/motion";
import { Attribution } from "@/components/site/wa-cta";
import { fontVars } from "@/lib/fonts";
import { dirOf, LOCALES } from "@/lib/locale";
import { waProps } from "@/lib/server/wa-props";
import { pageLocale, SITE_URL } from "@/lib/site";

export const metadata: Metadata = { metadataBase: new URL(SITE_URL) };
export const viewport: Viewport = { themeColor: "#102D25" };
export const generateStaticParams = () => LOCALES.map((locale) => ({ locale }));
// Pages are static, so the CDN would keep them for a year; refreshing hourly lets a deploy show up without a manual purge.
export const revalidate = 3600;

export default async function Layout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  const { locale, d } = await pageLocale(params);
  const c = d.common;
  const wa = await waProps(locale, d);
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: "BUYORA",
    alternateName: "بايورا",
    url: SITE_URL,
    slogan: c.tagline,
    description: d.meta.home.description,
    areaServed: "Riyadh, Saudi Arabia",
  };
  return (
    <html lang={locale} dir={dirOf(locale)} className={fontVars}>
      <body className="flex min-h-dvh flex-col">
        <noscript>
          <style>{`[data-reveal]{opacity:1!important;transform:none!important}`}</style>
        </noscript>
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
        <a href="#main" className="btn btn-lime btn-sm fixed start-4 top-4 z-[100] -translate-y-24 focus:translate-y-0">
          {c.skip}
        </a>
        <Attribution />
        <MotionRoot>
          <Header locale={locale} c={c} wa={wa} />
          <main id="main" className="flex-1">{children}</main>
          <Footer locale={locale} c={c} />
        </MotionRoot>
      </body>
    </html>
  );
}
