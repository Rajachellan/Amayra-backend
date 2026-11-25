export interface Ga4Item {
  item_id: string;
  item_name: string;
  price: number;
  quantity: number;
  item_brand?: string;
  item_category?: string;
  item_variant?: string;
  coupon?: string;
  discount?: number;
}

export interface Ga4PurchaseParams {
  transaction_id: string;
  value: number;
  currency: string;
  tax?: number;
  shipping?: number;
  coupon?: string;
  items: Ga4Item[];
}

export interface Ga4Event {
  name: "purchase" | string;
  params: Ga4PurchaseParams;
}

export interface Ga4MeasurementProtocolPayload {
  client_id: string;
  user_id?: string;
  timestamp_micros?: number;
  non_personalized_ads?: boolean;
  events: Ga4Event[];
}

export interface Ga4TrackResult {
  success: boolean;
  alreadyTracked?: boolean;
  inProgress?: boolean;
  eventId?: string;
  error?: string;
  reason?: string;
}

export interface Ga4ValidationMessage {
  fieldPath?: string;
  description?: string;
  validationCode?: string;
}

export interface Ga4DebugResponse {
  validationMessages?: Ga4ValidationMessage[];
}
