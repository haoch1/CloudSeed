import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Badge } from "@cloudflare/kumo/components/badge";
import { ArrowRightIcon, GlobeHemisphereWestIcon, StackIcon, PlusIcon } from "@phosphor-icons/react";
import { api, formatStorageClass } from "../api";
import { useAccount } from "../context";
import {
  Button,
  RefreshButton,
  Text,
  PageHeader,
  EmptyState,
  ErrorState,
  Table,
  Status,
} from "../ui";
import { TableSkeleton } from "../Skeleton";
import type { Bucket, Zone } from "../../shared/types";

export function Overview() {
  const { account } = useAccount();
  const navigate = useNavigate();
  const zones = useQuery({
    queryKey: ["zones", account?.id],
    queryFn: ({ signal }) =>
      api<Zone[]>(`/accounts/${account!.id}/dns/zones`, { signal }),
    enabled: Boolean(account),
  });
  const buckets = useQuery({
    queryKey: ["buckets", account?.id, "default"],
    queryFn: ({ signal }) =>
      api<Bucket[]>(`/accounts/${account!.id}/r2/buckets`, { signal }),
    enabled: Boolean(account),
  });
  return (
    <>
      <PageHeader
        title="概览"
        actions={
          <RefreshButton
            aria-label="刷新资源"
            disabled={!account}
            loading={zones.isFetching || buckets.isFetching}
            onClick={() => {
              void zones.refetch();
              void buckets.refetch();
            }}
          />
        }
      />
      {!account ? (
        <div className="panel">
          <EmptyState
            title="连接 Cloudflare 账号"
            action={
              <Button
                variant="primary"
                onClick={() => navigate("/settings?tab=accounts")}
              >
                <PlusIcon size={18} />
                添加账号
              </Button>
            }
          />
        </div>
      ) : (
        <div className="overview-resources">
          <section className="panel">
            <div className="section-heading">
              <div className="resource-title">
                <GlobeHemisphereWestIcon size={20} weight="duotone" aria-hidden="true" />
                <Text variant="heading" as="h2">域名</Text>
                {zones.data && (
                  <Badge variant="secondary">{zones.data.length}</Badge>
                )}
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => navigate("/dns")}
              >
                查看全部
                <ArrowRightIcon size={16} />
              </Button>
            </div>
            {zones.isPending ? (
              <TableSkeleton kind="summary" label="正在加载域名" rows={3} header={false} />
            ) : zones.error ? (
              <ErrorState
                error={zones.error}
                retry={() => void zones.refetch()}
              />
            ) : !zones.data?.length ? (
              <EmptyState title="暂无域名" />
            ) : (
              <div className="table-scroll">
                <Table layout="fixed" aria-label="域名">
                  <Table.Body>
                    {zones.data.slice(0, 5).map((zone) => (
                      <Table.Row key={zone.id}>
                        <Table.Cell>
                          <button
                            className="resource-link"
                            onClick={() => navigate(`/dns?zone=${zone.id}`)}
                          >
                            {zone.name}
                          </button>
                        </Table.Cell>
                        <Table.Cell><Status value={zone.status} /></Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table>
              </div>
            )}
          </section>
          <section className="panel">
            <div className="section-heading">
              <div className="resource-title">
                <StackIcon size={20} weight="duotone" aria-hidden="true" />
                <Text variant="heading" as="h2">R2 存储桶</Text>
                {buckets.data && (
                  <Badge variant="secondary">{buckets.data.length}</Badge>
                )}
              </div>
              <Button variant="ghost" size="sm" onClick={() => navigate("/r2")}>
                查看全部
                <ArrowRightIcon size={16} />
              </Button>
            </div>
            {buckets.isPending ? (
              <TableSkeleton kind="summary" label="正在加载存储桶" rows={3} header={false} />
            ) : buckets.error ? (
              <ErrorState
                error={buckets.error}
                retry={() => void buckets.refetch()}
              />
            ) : !buckets.data?.length ? (
              <EmptyState title="暂无存储桶" />
            ) : (
              <div className="table-scroll">
                <Table layout="fixed" aria-label="R2 存储桶">
                  <Table.Body>
                    {buckets.data.slice(0, 5).map((bucket) => (
                      <Table.Row key={bucket.name}>
                        <Table.Cell>
                          <button
                            className="resource-link"
                            onClick={() =>
                              navigate(
                                `/r2?bucket=${encodeURIComponent(bucket.name)}`,
                              )
                            }
                          >
                            {bucket.name}
                          </button>
                        </Table.Cell>
                        <Table.Cell>
                          {formatStorageClass(bucket.storage_class)}
                        </Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table>
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}
