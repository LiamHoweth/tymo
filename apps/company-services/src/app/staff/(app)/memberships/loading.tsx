import { Card, Skeleton } from "@/components/staff/Page";

export default function MembershipsLoading() {
  return (
    <div className="mx-auto max-w-5xl" aria-busy="true" aria-label="Loading members">
      <Skeleton className="mb-7 h-8 w-48" />
      <div className="flex gap-2">
        {["w-16", "w-24", "w-36", "w-28"].map((w, i) => (
          <Skeleton key={i} className={`h-11 shrink-0 rounded-full ${w}`} />
        ))}
      </div>
      <Skeleton className="mt-3 h-12 w-full rounded-full" />
      <Card className="mt-3 divide-y divide-line">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex items-start justify-between gap-4 px-5 py-4">
            <div className="flex-1">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="mt-2 h-4 w-56 max-w-full" />
            </div>
            <Skeleton className="h-6 w-20 rounded-full" />
          </div>
        ))}
      </Card>
      <Card className="mt-5 p-5">
        <Skeleton className="h-5 w-24" />
        {[0, 1].map((i) => (
          <div key={i} className="mt-4">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="mt-2 h-4 w-24" />
          </div>
        ))}
      </Card>
    </div>
  );
}
