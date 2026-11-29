import { Card, Skeleton } from "@/components/staff/Page";

/** Overview-shaped skeleton: period pills, the dark statement card, side cards, lists. */
export default function PaymentsLoading() {
  return (
    <div className="mx-auto max-w-5xl" aria-busy="true" aria-label="Loading payments">
      <Skeleton className="mb-7 h-8 w-52" />
      <div className="flex gap-2">
        {["w-28", "w-28", "w-32", "w-24"].map((w, i) => (
          <Skeleton key={i} className={`h-11 shrink-0 rounded-full ${w}`} />
        ))}
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] lg:gap-6">
        <div className="rounded-card bg-[#1b1e25] p-6">
          <Skeleton className="h-3 w-32 bg-white/15" />
          <Skeleton className="mt-3 h-11 w-48 bg-white/15" />
          <Skeleton className="mt-3 h-4 w-40 bg-white/10" />
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="mt-5 flex justify-between">
              <Skeleton className="h-4 w-28 bg-white/10" />
              <Skeleton className="h-4 w-20 bg-white/10" />
            </div>
          ))}
          <Skeleton className="mt-6 h-11 w-full rounded-full bg-white/10" />
        </div>
        <div className="flex flex-col gap-4">
          {[0, 1].map((i) => (
            <Card key={i} className="p-5">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="mt-4 h-8 w-20" />
              <Skeleton className="mt-3 h-4 w-full" />
            </Card>
          ))}
        </div>
      </div>
      <div className="mt-4 grid gap-4 lg:mt-6 lg:grid-cols-2 lg:gap-6">
        {[0, 1, 2, 3].map((i) => (
          <Card key={i} className="p-5">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="mt-4 h-4 w-full" />
            <Skeleton className="mt-3 h-4 w-3/4" />
          </Card>
        ))}
      </div>
    </div>
  );
}
