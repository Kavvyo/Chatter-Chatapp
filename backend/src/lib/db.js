import mongoose from 'mongoose';
import dns from 'node:dns';

// Fix for Windows / ISP DNS resolvers that refuse SRV queries on mongodb+srv://
// On Linux production hosts, keep the container's local VPC DNS resolver for <1ms lookups.
if (process.platform === 'win32') {
    try {
        dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']);
    } catch {
        // ignore
    }
}

export const connectDB = async () => {
    try {
        const conn = await mongoose.connect(process.env.MONGODB_URI, {
            maxPoolSize: 20,
            minPoolSize: 5,
            serverSelectionTimeoutMS: 5000,
            socketTimeoutMS: 45000,
            family: 4,
        });
        console.log(`MongoDB connected: ${conn.connection.host}`);
    } catch (error) {
        console.log(`MongoDB Connection Error: ${error}`);
    }
};
