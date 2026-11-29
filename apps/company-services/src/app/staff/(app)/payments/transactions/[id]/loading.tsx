import { Card, Skeleton } from "@/components/staff/Page";

export default function TransactionLoading() {
  return (
    <div className="mx-auto max-w-5xl" aria-busy="true" aria-label="Loading the payment">
      <Skeleton className="mb-3 h-4 w-28" />
      <Skeleton className="mb-3 h-5 w-48" />
      <Skeleton className="mb-3 h-8 w-40" />
      <Skeleton className="mb-7 h-5 w-64 max-w-full" />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-6">
        <div className="rounded-card bg-[#1b1e25] p-6 lg:col-start-2 lg:row-start-1">
          <Skeleton className="h-3 w-20 bg-white/15" />
          <Skeleton className="mt-3 h-7 w-28 bg-white/15" />
          <Skeleton className="mt-3 h-4 w-44 bg-white/10" />
          <Skeleton className="mt-6 h-12 w-full rounded-full bg-white/10" />
        </div>
        <div className="flex flex-col gap-4 lg:col-start-1 lg:row-start-1">
          {[6, 5, 1].map((rows, i) => (
            <Card key={i} className="p-5">
              <Skeleton className="mb-4 h-5 w-28" />
              {Array.from({ length: rows }, (_, j) => (
                <div key={j} className="flex justify-between gap-4 py-2.5">
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-4 w-20" />
                </div>
              ))}
            </Card>
          ))}
        </div>
      </div>
    </div>
  );
}
