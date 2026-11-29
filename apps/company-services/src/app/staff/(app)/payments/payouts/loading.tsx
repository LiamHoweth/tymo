import { Card, Skeleton } from "@/components/staff/Page";

export default function PayoutsLoading() {
  return (
    <div className="mx-auto max-w-3xl" aria-busy="true" aria-label="Loading payouts">
      <Skeleton className="mb-3 h-4 w-24" />
      <Skeleton className="mb-3 h-8 w-44" />
      <Skeleton className="mb-7 h-4 w-72 max-w-full" />
      <Card className="divide-y divide-line px-5">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex justify-between gap-4 py-4">
            <div>
              <Skeleton className="h-4 w-24" />
              <Skeleton className="mt-2 h-4 w-48" />
            </div>
            <Skeleton className="h-6 w-20 rounded-full" />
          </div>
        ))}
      </Card>
    </div>
  );
}
