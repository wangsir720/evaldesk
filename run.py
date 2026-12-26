"""本地启动：python run.py  →  http://127.0.0.1:8787"""
import os
import uvicorn

if __name__ == "__main__":
    uvicorn.run("app.main:app", host=os.environ.get("HOST", "127.0.0.1"),
                port=int(os.environ.get("PORT", "8787")), reload=False)
