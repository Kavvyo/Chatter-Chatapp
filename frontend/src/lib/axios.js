import axios from 'axios';

const BACKEND_URL = (import.meta.env.VITE_BACKEND_URL || "https://chatter-chatapp.duckdns.org").replace(/\/+$/, "");

export const axiosInstanace = axios.create({
    baseURL: import.meta.env.MODE === "development" ? "http://localhost:5001/api" : `${BACKEND_URL}/api`,
    withCredentials: true,
    timeout: 15000,
});
