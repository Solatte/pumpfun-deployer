export type DeployRequest = {
  name: string;
  symbol: string;
  description?: string;
  imageBase64: string;
  imageMimeType?: string;
  twitter?: string;
  telegram?: string;
  website?: string;
  showName?: boolean;
  createdOn?: string;
  coin_community?: string;
};

export type DeployResult = {
  mint: string;
  signature: string;
  metadataUri: string;
  tokenUrl: string;
  buyAmountSol: number;
  idempotencyKey: string;
  bundleId?: string;
  signatures?: string[];
};
