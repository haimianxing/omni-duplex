import uvicorn


if __name__ == "__main__":
    uvicorn.run("src.omni_duplex_gateway.app:app", host="0.0.0.0", port=8090, reload=False)

