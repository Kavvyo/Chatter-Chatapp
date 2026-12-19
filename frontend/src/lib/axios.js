import axios from 'axios';

const BACKEND_URL = (import.meta.env.VITE_BACKEND_URL || "https://chatter-chatapp.duckdns.org").replace(/\/+$/, "");
const WEB_TOKEN_KEY = "chatter_web_token";

export function getWebAuthToken() {
    try {
        return typeof localStorage !== "undefined" ? localStorage.getItem(WEB_TOKEN_KEY) || "" : "";
    } catch {
        return "";
    }
}

export function setWebAuthToken(token) {
    try {
        if (typeof localStorage === "undefined") return;
        if (typeof token === "string" && token.trim()) {
            localStorage.setItem(WEB_TOKEN_KEY, token.trim());
        } else {
            localStorage.removeItem(WEB_TOKEN_KEY);
        }
    } catch {
        // ignore storage errors
    }
}

export function clearWebAuthToken() {
    setWebAuthToken("");
}

export const axiosInstanace = axios.create({
    baseURL: import.meta.env.MODE === "development" ? "http://localhost:5001/api" : `${BACKEND_URL}/api`,
    withCredentials: true,
    timeout: 15000,
});

axiosInstanace.interceptors.request.use((config) => {
    const token = getWebAuthToken();
    if (token && !config.headers?.Authorization) {
        config.headers = config.headers || {};
        config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
});

axiosInstanace.interceptors.response.use(
    (response) => {
        const token = response?.data?.token;
        if (typeof token === "string" && token.trim()) {
            setWebAuthToken(token);
        }
        return response;
    },
    (error) => {
        if (error?.response?.status === 401) {
            const url = String(error?.config?.url || "").toLowerCase();
            if (!url.includes("/auth/login") && !url.includes("/auth/signup")) {
                clearWebAuthToken();
            }
        }
        return Promise.reject(error);
    }
);
