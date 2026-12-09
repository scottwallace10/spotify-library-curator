import { getSession } from "@/lib/session";
import { DashboardClient } from "@/components/DashboardClient";

export const dynamic = "force-dynamic";

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const session = await getSession();
  const params = await searchParams;
  const missingEnv = [
    !process.env.DATABASE_URL && !process.env.POSTGRES_URL ? "DATABASE_URL" : null,
    !process.env.SPOTIFY_CLIENT_ID ? "SPOTIFY_CLIENT_ID" : null,
    !process.env.SESSION_SECRET && !process.env.APP_SECRET ? "SESSION_SECRET" : null,
  ].filter(Boolean) as string[];

  return (
    <DashboardClient
      initialAuthenticated={session !== null}
      authError={params.error || null}
      missingEnv={missingEnv}
    />
  );
}
