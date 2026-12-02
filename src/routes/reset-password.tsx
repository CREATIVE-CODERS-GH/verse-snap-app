import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { FullScreenLoading } from "@/components/search-states";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { supabase } from "@/integrations/supabase/client";

export const Route = createFileRoute("/reset-password")({
  ssr: false,
  head: () => ({
    meta: [
      { title: "Set a new password — Verse Snap" },
      { name: "description", content: "Choose a new password for your Verse Snap account." },
      { property: "og:title", content: "Set a new password — Verse Snap" },
      { property: "og:description", content: "Choose a new password for your Verse Snap account." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: ResetPasswordPage,
});

function ResetPasswordPage() {
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<"checking" | "valid" | "invalid">("checking");

  // The emailed link signs the visitor in with a short-lived recovery session. Without one there is
  // nothing to update, so say so instead of showing a form that can only fail.
  useEffect(() => {
    let active = true;
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (active && session && (event === "PASSWORD_RECOVERY" || event === "SIGNED_IN")) {
        setLink("valid");
      }
    });
    void supabase.auth.getSession().then(({ data: current }) => {
      if (!active) return;
      setLink((state) => (current.session ? "valid" : state === "valid" ? state : "invalid"));
    });
    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, []);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    const { error } = await supabase.auth.updateUser({ password });
    setBusy(false);
    if (error) {
      toast(error.message);
      return;
    }
    toast("Password updated");
    navigate({ to: "/", replace: true });
  }

  if (link === "checking") {
    return <FullScreenLoading title="Checking your link…" />;
  }

  if (link === "invalid") {
    return (
      <div className="mx-auto flex min-h-screen w-full max-w-[26rem] flex-col justify-center px-6 py-12">
        <h1 className="font-serif text-2xl font-semibold tracking-tight">This link has expired</h1>
        <p className="mt-1.5 text-[0.9375rem] text-muted-foreground">
          Password reset links work once and expire quickly. Request a new one from the sign-in
          page.
        </p>
        <Button asChild className="mt-7 h-11 w-full">
          <Link to="/auth">Back to sign in</Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-[26rem] flex-col justify-center px-6 py-12">
      <h1 className="font-serif text-2xl font-semibold tracking-tight">Set a new password</h1>
      <p className="mt-1.5 text-[0.9375rem] text-muted-foreground">
        Choose a password you will remember.
      </p>
      <form onSubmit={handleSubmit} className="mt-7 space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="new-password">New password</Label>
          <Input
            id="new-password"
            type="password"
            autoComplete="new-password"
            required
            minLength={6}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            className="h-11"
          />
        </div>
        <Button type="submit" className="h-11 w-full" disabled={busy}>
          Update password
        </Button>
      </form>
    </div>
  );
}
