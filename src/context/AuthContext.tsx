import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';

interface User {
  id: number;
  username: string;
  publicName: string;
  display: string;
  introduction?: string;
  contact?: string;
  contact_on?: boolean;
  twitter_username?: string | null;
  reddit_username?: string | null;
  substack_username?: string | null;
  totp_enabled?: boolean;
  admin?: boolean;
}

interface AuthContextType {
  user: User | null;
  signedIn: boolean;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  register: (username: string, display: string, password: string) => Promise<void>;
  logout: () => Promise<boolean>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | null>(null);

const API = '/api';

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading,setLoading]=useState(true);
  const refreshUser=useCallback(async()=>{
    try {
      const res=await fetch(API+'/auth/status',{cache:'no-store'});
      if(res.ok)setUser(await res.json());
      else if(res.status===401)setUser(null);
    } catch { /* Leave an existing session intact during connectivity loss. */ }
    finally {setLoading(false)}
  },[]);
  useEffect(()=>{try{localStorage.removeItem('token')}catch{}},[]);

  useEffect(() => { refreshUser(); }, [refreshUser]);

  const login = async (username: string, password: string) => {
    const res = await fetch(`${API}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) throw new Error((await res.json()).error || 'Login failed');
    const data = await res.json();

    setUser({ id: data.userId, username: data.username, publicName: data.publicName, display: data.publicName });

  };

  const register = async (username: string, display: string, password: string) => {
    const res = await fetch(`${API}/auth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, display, password }),
    });
    if (!res.ok) throw new Error((await res.json()).error || 'Registration failed');
    const data = await res.json();

    setUser({ id: data.userId, username: data.username, publicName: data.publicName, display: data.publicName });

  };

  const logout = async () => {
    try {
      const res=await fetch(API+'/auth/logout',{method:'POST'});
      if(!res.ok)throw Error();
      setUser(null);
      return true;
    } catch { window.alert('Sign out failed. Please retry.'); return false; }
  };

  return (
    <AuthContext.Provider value={{ user, signedIn: !!user, loading, login, register, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}

export function authHeaders(): Record<string,string> {
  return {'Content-Type':'application/json'};
}
