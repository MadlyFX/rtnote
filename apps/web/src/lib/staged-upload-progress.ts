export const STAGED_UPLOAD_PROGRESS_EVENT = "rtnote:staged-upload-progress";

export type StagedUploadProgress = {
  stagedId: string;
  filename: string;
  uploadedBytes: number;
  totalBytes: number;
  phase: "uploading" | "completing" | "confirmed" | "error";
};

export const emitStagedUploadProgress = (progress: StagedUploadProgress) => {
  window.dispatchEvent(new CustomEvent(STAGED_UPLOAD_PROGRESS_EVENT, { detail: progress }));
};
