import { Notice } from "@tymo/ui";

/** Unknown, finished or non-demo checkout session. */
export default function CheckoutNotFound() {
  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-4 py-16">
      <h1 className="text-[22px] font-bold text-text">This checkout isn&apos;t open</h1>
      <Notice className="mt-4">
        The link may have expired, already been used, or isn&apos;t right. You haven&apos;t been charged. Go back to
        the facility&apos;s page to start again.
      </Notice>
    </main>
  );
}
