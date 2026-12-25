import mongoose, { Schema, type Model } from 'mongoose';

export interface ShipmentRecord {
  orgId: string; orderId: string; requestKey: string; requestHash: string;
  carrier: string; trackingNumber: string;
  lines: Array<{ productId: string; quantity: number }>;
  status: 'label_created' | 'shipped' | 'out_for_delivery' | 'attempted' | 'exception' | 'returned_to_sender' | 'delivered';
  shippedAt: Date; deliveredAt?: Date;
  createdBy: string; deliveryProof?: string;
  /** Private operations data; never exposed by public tracking. */
  dropoff?: {
    name: string; phone: string; line1: string; line2?: string;
    city: string; state?: string; postalCode?: string; country: string;
  };
  parcel?: { weightKg?: number; unitCount?: number; lengthCm?: number; widthCm?: number; heightCm?: number };
  carrierRef?: string;
  label?: { provider: string; labelId: string; labelUrl?: string; requestKey: string; createdAt: Date };
}
const ShipmentSchema = new Schema<ShipmentRecord>({
  orgId: { type: String, required: true, immutable: true }, orderId: { type: String, required: true, immutable: true },
  requestKey: { type: String, required: true, immutable: true }, requestHash: { type: String, required: true, immutable: true },
  carrier: { type: String, required: true }, trackingNumber: { type: String, required: true },
  lines: { type: [{ _id: false, productId: String, quantity: { type: Number, min: 1, validate: Number.isSafeInteger } }], required: true },
  status: { type: String, enum: ['label_created', 'shipped', 'out_for_delivery', 'attempted', 'exception', 'returned_to_sender', 'delivered'], default: 'shipped' },
  shippedAt: { type: Date, default: Date.now }, deliveredAt: Date,
  createdBy: { type: String, required: true }, deliveryProof: { type: String, maxlength: 500 },
  dropoff: {
    type: new Schema({
      name: { type: String, required: true, maxlength: 120 },
      phone: { type: String, required: true, maxlength: 24 },
      line1: { type: String, required: true, maxlength: 200 },
      line2: { type: String, maxlength: 200 },
      city: { type: String, required: true, maxlength: 80 },
      state: { type: String, maxlength: 80 },
      postalCode: { type: String, maxlength: 12 },
      country: { type: String, required: true, maxlength: 8 },
    }, { _id: false }),
    default: undefined,
  },
  parcel: {
    type: new Schema({
      weightKg: Number, unitCount: Number, lengthCm: Number, widthCm: Number, heightCm: Number,
    }, { _id: false }),
    default: undefined,
  },
  carrierRef: { type: String, maxlength: 120 },
  label: {
    type: new Schema({
      provider: { type: String, required: true },
      labelId: { type: String, required: true },
      labelUrl: { type: String, maxlength: 2000 },
      requestKey: { type: String, required: true },
      createdAt: { type: Date, required: true },
    }, { _id: false }),
    default: undefined,
  },
}, { collection: 'shipments' });
ShipmentSchema.index({ orgId: 1, requestKey: 1 }, { unique: true });
ShipmentSchema.index({ orgId: 1, orderId: 1, shippedAt: -1 });
export const Shipment: Model<ShipmentRecord> = mongoose.models.Shipment || mongoose.model('Shipment', ShipmentSchema);
