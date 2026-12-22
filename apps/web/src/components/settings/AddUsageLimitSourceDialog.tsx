import type { EnvironmentId, SecretReference, UnifiedSettings } from "@t3tools/contracts";
import { parseUrl } from "@t3tools/shared/url";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { sourceIdFromUrl } from "./AddUsageLimitSourceDialog.logic";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { Label } from "../ui/label";

const NANOGPT_DEFAULT_URL = "https://nano-gpt.com/api/management/v1/subscription/usage";
const NANOGPT_DEFAULT_LABEL = "NanoGPT";

/** Send the management key once to server secret storage; settings retain only a redaction marker. */
export function AddUsageLimitSourceDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  sources,
  kind = "cliproxy",
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly kind?: "cliproxy" | "http" | "nanogpt";
  readonly sources: UnifiedSettings["usageLimitSources"];
}) {
  const gt = useGT();
  const formId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const nanogpt = kind === "nanogpt";
  const http = kind === "http";
  const [label, setLabel] = useState(nanogpt ? NANOGPT_DEFAULT_LABEL : "");
  const [url, setUrl] = useState(nanogpt ? NANOGPT_DEFAULT_URL : "");
  const secretSources = useSecretSources(environmentId);
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>("");
  const [keyValid, setKeyValid] = useState(true);
  const managementKey = typeof keyDraft === "string" ? keyDraft.trim() : keyDraft;
  const trimmedUrl = url.trim();
  const endpoint = parseUrl(trimmedUrl);
  const validHttpUrl =
    endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password;
  const canSave =
    keyValid &&
    (http
      ? validHttpUrl
      : nanogpt
        ? validHttpUrl && managementKey !== ""
        : trimmedUrl.length > 0 && managementKey !== "");

  const reset = () => {
    setLabel(nanogpt ? NANOGPT_DEFAULT_LABEL : "");
    setUrl(nanogpt ? NANOGPT_DEFAULT_URL : "");
    setKeyDraft("");
    setKeyValid(true);
  };

  const save = () => {
    if (!canSave) return;
    const id = sourceIdFromUrl(trimmedUrl, sources, kind);
    updateSettings({
      usageLimitSources: {
        [id]: {
          kind,
          ...(label.trim() ? { label: label.trim() } : {}),
          url: trimmedUrl,
          managementKey,
          enabled: true,
        },
      },
    });
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {nanogpt ? (
              <T>Add NanoGPT</T>
            ) : http ? (
              <T>Add an HTTP quota source</T>
            ) : (
              <T>Add a CLIProxyAPI hub</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {nanogpt ? (
              <T>
                Read your NanoGPT subscription usage on <Var>{environmentLabel}</Var>. The key stays
                on that server.
              </T>
            ) : http ? (
              <T>
                Read quotas from an endpoint on <Var>{environmentLabel}</Var>.
              </T>
            ) : (
              <T>
                Show the quota of every Codex, Claude, and Grok account the hub pools, next to the
                providers on <Var>{environmentLabel}</Var>. The key stays on that server.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-url">
                {http || nanogpt ? <T>Endpoint URL</T> : <T>Hub URL</T>}
              </Label>
              <Input
                id="usage-source-url"
                placeholder={nanogpt ? NANOGPT_DEFAULT_URL : "https://hub.example.ts.net:8318"}
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                autoFocus={!nanogpt}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-key">
                {nanogpt ? (
                  <T>API key</T>
                ) : http ? (
                  <T>Bearer token (optional)</T>
                ) : (
                  <T>Management key</T>
                )}
              </Label>
              <SecretSourceInput
                id="usage-source-key"
                aria-label={
                  nanogpt ? gt`API key` : http ? gt`Bearer token (optional)` : gt`Management key`
                }
                value={keyDraft}
                sources={secretSources}
                environmentId={environmentId}
                onChange={(event) => setKeyDraft(event.target.value)}
                onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                onValidityChange={setKeyValid}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-label">
                <T>Label (optional)</T>
              </Label>
              <Input
                id="usage-source-label"
                placeholder={gt`Defaults to the hub's host name`}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            {nanogpt ? <T>Add NanoGPT</T> : http ? <T>Add source</T> : <T>Add hub</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
