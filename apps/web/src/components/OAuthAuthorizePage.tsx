import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { AlertCircle, Check, ShieldCheck } from "lucide-react";
import type { AuthUser } from "@rtnote/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { AccessLevelPicker, NotebookGrantEditor } from "@/components/settings/McpConfigCard";
import {
  ALL_TOKEN_SCOPES,
  createNotebookGrantDraft,
  getStoredTokenAccessLevel,
  getTokenScopesForAccessLevel,
  type TokenAccessLevel,
} from "@/components/settings/settings-utils";
import { api } from "@/lib/api";

const Problem = ({ title, detail }: { title: string; detail: string }) => {
  const { t } = useTranslation();
  return (
    <div className="grid gap-3">
      <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50/70 p-3 text-xs text-rose-900">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
        <div className="grid gap-1">
          <span className="font-medium">{title}</span>
          <span>{detail}</span>
        </div>
      </div>
      <div className="flex justify-end">
        <Button asChild variant="outline" size="sm">
          <Link to="/">{t("mcp.oauthAuthorize.returnToWorkspace")}</Link>
        </Button>
      </div>
    </div>
  );
};

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="grid gap-0.5">
    <dt className="text-slate-500">{label}</dt>
    <dd className="break-all text-slate-900">{children}</dd>
  </div>
);

/**
 * Asks the signed-in person whether an MCP client may use their notes. The
 * client chooses everything in the address, including its own name, so the page
 * leads with the host that the server verified.
 */
export const OAuthAuthorizePage = ({ user }: { user: AuthUser | null }) => {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const param = (name: string) => searchParams.get(name)?.trim() ?? "";
  const request = {
    clientId: param("client_id"),
    redirectUri: param("redirect_uri"),
    codeChallenge: param("code_challenge"),
    codeChallengeMethod: param("code_challenge_method"),
    resource: param("resource") || null,
    scope: param("scope") || null,
  };
  const isComplete = Boolean(request.clientId && request.redirectUri && request.codeChallenge)
    && param("response_type") === "code"
    && request.codeChallengeMethod === "S256";

  const clientQuery = useQuery({
    queryKey: ["mcp-oauth-client", request],
    queryFn: () => api.getMcpOAuthClientMetadata(request),
    enabled: isComplete,
    retry: false,
    // Refetching while the person decides could swap the page for an error.
    staleTime: Infinity,
  });
  const client = clientQuery.data;

  // Null until the person picks a level, so the client's request decides it.
  const [chosenLevel, setChosenLevel] = useState<TokenAccessLevel | null>(null);
  const [grantDraft, setGrantDraft] = useState(() => createNotebookGrantDraft());
  const [isLeaving, setIsLeaving] = useState(false);
  const requestedLevel = client && getStoredTokenAccessLevel(client.defaultGrantedScopes, ALL_TOKEN_SCOPES) === "read-only"
    ? "read-only"
    : "full";
  const accessLevel = chosenLevel ?? requestedLevel;
  const isLimited = accessLevel === "custom";

  const notebooksQuery = useQuery({
    queryKey: ["notebooks"],
    queryFn: () => api.listNotebooks(),
    enabled: Boolean(client),
  });

  const decisionMutation = useMutation({
    mutationFn: api.submitMcpOAuthAuthorize,
    onSuccess: ({ redirectUrl }) => {
      setIsLeaving(true);
      window.location.assign(redirectUrl);
    },
  });

  // Going back from the app restores this page as it was left.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setIsLeaving(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  const decide = (decision: "approve" | "deny") => {
    decisionMutation.mutate({
      ...request,
      codeChallengeMethod: "S256",
      state: searchParams.get("state") ?? undefined,
      decision,
      ...(decision === "approve"
        ? {
            scopes: getTokenScopesForAccessLevel(accessLevel, ALL_TOKEN_SCOPES),
            notebookIds: isLimited ? grantDraft.notebookIds : null,
            ...(isLimited ? { notebookAccessLevel: grantDraft.level } : {}),
          }
        : {}),
    });
  };

  const describeError = (error: Error | null) => error?.message || t("mcp.oauthAuthorize.errorGeneric");
  const isBusy = decisionMutation.isPending || isLeaving;

  return (
    <main className="flex min-h-[100dvh] items-center justify-center bg-slate-50 px-4 py-8 text-slate-900">
      <Card className="w-full max-w-xl border-slate-200 bg-card shadow-sm">
        <CardHeader className="border-b border-slate-100 pb-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <CardTitle className="text-base font-semibold text-slate-950">{t("mcp.oauthAuthorize.title")}</CardTitle>
              {client ? (
                <CardDescription className="break-words text-xs text-slate-500">
                  {t("mcp.oauthAuthorize.subtitle", { host: client.clientHost })}
                </CardDescription>
              ) : null}
            </div>
          </div>
        </CardHeader>

        <CardContent className="grid gap-4 pt-5">
          {!isComplete ? (
            <Problem title={t("mcp.oauthAuthorize.invalidTitle")} detail={t("mcp.oauthAuthorize.invalidParams")} />
          ) : clientQuery.isError ? (
            <Problem title={t("mcp.oauthAuthorize.invalidTitle")} detail={describeError(clientQuery.error)} />
          ) : !client ? (
            <div role="status" className="rounded-lg border border-slate-200/80 bg-slate-50 p-4 text-xs text-slate-600">
              {t("mcp.oauthAuthorize.verifying")}
            </div>
          ) : (
            <>
              <dl className="grid gap-2.5 rounded-lg border border-slate-200/80 bg-slate-50/70 p-3.5 text-xs">
                <Fact label={t("mcp.oauthAuthorize.clientHostLabel")}>
                  <span className="text-sm font-semibold">{client.clientHost}</span>
                </Fact>
                {client.clientName !== client.clientHost ? (
                  <Fact label={t("mcp.oauthAuthorize.clientNameLabel")}>{client.clientName}</Fact>
                ) : null}
                <Fact label={t("mcp.oauthAuthorize.redirectUriLabel")}>
                  <span className="font-mono text-[11px]">{client.redirectUri}</span>
                </Fact>
                {user ? (
                  <Fact label={t("mcp.oauthAuthorize.accountLabel")}>{user.displayName || user.username}</Fact>
                ) : null}
              </dl>

              {client.redirectsToThisDevice ? (
                <p className="rounded-lg border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-900">
                  {t("mcp.oauthAuthorize.deviceNotice")}
                </p>
              ) : null}

              <div className="grid gap-3 rounded-lg border border-slate-200/80 bg-slate-50/70 p-3.5">
                <span className="text-xs font-medium text-slate-800">{t("mcp.oauthAuthorize.permissionsTitle")}</span>
                <AccessLevelPicker name="oauth-access-level" value={accessLevel} onChange={setChosenLevel} />
                {isLimited ? (
                  <div className="border-t border-slate-200/70 pt-3">
                    <NotebookGrantEditor
                      notebooks={notebooksQuery.data?.notebooks ?? []}
                      draft={grantDraft}
                      onChange={setGrantDraft}
                      idPrefix="oauth-access"
                    />
                  </div>
                ) : null}
              </div>

              {decisionMutation.isError ? (
                <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50/70 p-3 text-xs text-rose-900">
                  {describeError(decisionMutation.error)}
                </div>
              ) : null}

              <div className="flex items-center justify-end gap-2 pt-1">
                {isLeaving ? (
                  <span role="status" className="mr-auto text-xs text-slate-600">{t("mcp.oauthAuthorize.redirecting")}</span>
                ) : null}
                <Button type="button" variant="outline" disabled={isBusy} onClick={() => decide("deny")}>
                  {t("mcp.oauthAuthorize.deny")}
                </Button>
                <Button
                  type="button"
                  variant="solid"
                  disabled={isBusy || (isLimited && grantDraft.notebookIds.length === 0)}
                  onClick={() => decide("approve")}
                >
                  <Check className="h-3.5 w-3.5" />
                  {t("mcp.oauthAuthorize.approve")}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </main>
  );
};
