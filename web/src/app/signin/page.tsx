import { signIn } from "@/auth";
import { Button } from "@/components/ui/button";

export default function SignInPage() {
  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-4 px-4 py-10">
      <h1 className="text-xl font-semibold">Entrar</h1>
      <form
        action={async () => {
          "use server";
          await signIn("cognito", { redirectTo: "/" });
        }}
      >
        <Button type="submit">Entrar con Cognito</Button>
      </form>
    </main>
  );
}