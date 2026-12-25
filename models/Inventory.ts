import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IInventory extends Document {
    orgId: string;
    name: string;
    nameKey?: string;
    category: string;
    quantity: number;
    reservedQuantity?: number;
    quarantinedQuantity?: number;
    archived?: boolean;
    archivedAt?: Date;
    archiveReason?: string;
    createdAt?: Date;
    price: number;
    stock_alert_level: number;
    warehouse_location: string;
}

const InventorySchema = new Schema<IInventory>({
    orgId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    nameKey: { type: String, lowercase: true, trim: true, index: true },
    category: { type: String, required: true },
    quantity: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    reservedQuantity: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    quarantinedQuantity: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    archived: { type: Boolean, default: false },
    archivedAt: { type: Date },
    archiveReason: { type: String, maxlength: 500 },
    createdAt: { type: Date, default: Date.now, immutable: true },
    price: { type: Number, required: true },
    stock_alert_level: { type: Number, required: true },
    warehouse_location: { type: String, required: true },
}, {
    collection: 'inventory',
    timestamps: false,
});

(InventorySchema as any).pre('validate', function (this: any, next: any) {
    const doc = this as IInventory;
    if (doc.name && !doc.nameKey) {
        doc.nameKey = doc.name.toLowerCase().trim();
    }
    next();
});

InventorySchema.index({ orgId: 1, name: 1 });

export const Inventory: Model<IInventory> = mongoose.models.Inventory || mongoose.model<IInventory>('Inventory', InventorySchema);